# CLAUDE.md - DreamWeave Web

DreamWeave Web is the DreamWeave fork of webAC: a browser client for the DreamWeave Asheron's Call server
(ACE). Upstream is https://github.com/jakemmarsh/webac; our changes live under `packages/renderer/src/dreamweave/`,
`deploy/web/env/dreamweave*.json`, `deploy/web/site-dreamweave/` and `services/ws-tcp-bridge` (the relay).
Read `NOTICE.md` for what this fork is and is not.

## Hard rules

- `gh` defaults to the UPSTREAM repo here. Every `gh pr create` / `gh pr view` / `gh pr merge` must pass
  `--repo Awful-Waffle-Rofl/dreamweave-web` (and `--base main` on create), or it targets jakemmarsh/webac.
- DreamWeave never hosts, streams or bundles the game's dat files, and never uses webAC's dat CDN. Players
  either download the community archive in their own browser after consenting (from mega.nz, or from its
  copy at archive.org when mega fails or is slow), or pick their own files. No dat or game-file request
  before that consent. The archive.org copy is read in full by one GET that is cancelled at
  `MEGA_ARCHIVE.forbiddenFromOffset`: no byte at or past it may reach any buffer that is written, hashed or
  kept (`files/archiveStream.ts`).
- One owner-approved exception (2026-11-29): the character-creation preview set. DreamWeave hosts, on its
  own server and outside git, only the portal.dat entries the character creator's paper doll reads
  (heritage and body setups, starter clothing, hair, face and skin palettes and their textures), built by
  the chargen set tool from the pinned portal.dat. The client fetches each piece on demand while the
  player uses the creator. Apart from the world map set below, no world data (cell.dat, landblocks,
  environments, regions, sounds) and no other portal.dat entry is ever hosted, and the set is never
  committed to this repository.
- A second owner-approved exception (2026-12-04): the world map set. DreamWeave hosts, on its own server
  and outside git, one baked picture of the landscape (a 4080 px JPEG and a 1020 px overview), rendered
  by the world map tool (`npm run world-map`) from the pinned cell.dat and portal.dat. It holds pixels
  only: no landblock, terrain, height, object or texture data a client could parse back into world files.
  It is fetched when the Map panel or World Map window opens, and is never committed to this repository
  (`docs/world-map-set.md`). Nothing else derived from cell.dat is hosted.
- In-game automation is allowed in the DreamWeave edition, except inside Threads, where it must be off
  (owner ruling 2026-12-01; the server rules ban automation in Threads only). It ships through the auto-play
  switch (Auto Fight and Patrol, design: `docs/superpowers/specs/2026-12-01-autoplay-mvp-design.md`), which
  must refuse to start, and stop, inside a Thread. Upstream's wider automation surface stays off until a
  scoped release turns a piece on: the agent/MCP API, Claude pairing, relay automation, routine sync, and the
  VirindiTank / UtilityBelt / Mag-Tools / GoArrow windows and chat commands. `isDreamWeave()` in
  `packages/renderer/src/dreamweave/edition.ts` is only the edition predicate; the switch for that upstream
  surface is `automationAllowed()` in the same file, false for DreamWeave. Any new automation entry point
  must go through a guard in `packages/renderer/src/dreamweave/automationEntry.ts` or check its own switch
  in `edition.ts` - never `isDreamWeave()` alone. Switches are code constants, never config values.
- The relay (`services/ws-tcp-bridge`, dreamweave-web#4) fails closed when SPP is on: it refuses to start if
  any of `BRIDGE_MCP`, `BRIDGE_MCP_DEV_TOKENS`, `BRIDGE_MCP_ACCOUNTS`, `BRIDGE_AUTOMATION_ACCOUNTS`,
  `BRIDGE_PREVIEW_ACCOUNTS`, `BRIDGE_HANDOVER_SECRET`, `BRIDGE_MCP_SECRET` or `BRIDGE_EGRESS_SERVERS` is
  non-empty, if `BRIDGE_ROUTINES_DIR` is not exactly `none`, or if the trusted-proxy pair is missing. With
  SPP off it does not check; keep the DreamWeave env template's `BRIDGE_SPP=1`.
- Keep upstream files' diffs minimal: put DreamWeave code under `dreamweave/` and call it from guarded hook
  points (`isDreamWeave()`), so upstream merges stay easy.
- ASCII hyphens only in code, docs, commits and player-facing text.
- The front door (`packages/renderer/src/dreamweave/frontdoor/`) is the LIVE sign-in, character select and
  creation path; the engine's own select and creation screens are deprecated (owner ruling 2026-12-02). Build and
  test pre-game work (warm-up, HUD prewarm, audio init) on the door path, and add nothing new to the old screens.
  Never infer the door's status from the code default or the committed env files: it is opt-in there
  (`deploy/web/entrypoint.sh:37-38`), and the live stage env turns it on with `ACJS_FRONT_DOOR=1` (ACE
  `deploy/stage/docker-compose.yml:163-165`). Prod's `dw-web` does not set it yet, by design, until the prod web
  client is enabled. Perf tools that log in by URL (`?ace&account=..`) skip the door, so their pre-game numbers
  are not door-path numbers.

**Vite only bundles an asset referenced as `new URL(<string or template literal>, import.meta.url)`.** A variable first argument works under `vite dev` and in vitest but is left unrewritten by `vite build`, so the file is never emitted and 404s in production - silently, when `font-display: swap` falls back to another font. Real case (2026-12-06, PR #306): the combat-text fonts. `tools/check-built-assets.mjs` runs after the web image's vite build and fails when a source `.woff2` has no hashed copy in the build output.

## Browser-UX exceptions to retail

Named places where the client deliberately differs from the decompiled retail client, so a parity check does not
"fix" them back. Add a line here when you add one.

- **Portal space exit (2026-12-21).** Retail holds the tunnel 2-5 s after the destination is in (TELEPORT_ANIM_MIN_CONTINUE_TIME 2 s, then a wait
  for the 120-frame loop to be 1.1-1.3 s from its end, 5 s cap). An ARRIVAL of ours leaves CONTINUE 0.3 s after the later of `end()` and the pass
  that first showed the tunnel, or when the arrival's hold drops, whichever is later (`TELEPORT_ANIM_CONTINUE_FLOOR_TIME`,
  `effects/PortalSpaceModel.ts`). A LOGOFF keeps retail's CONTINUE timing exactly (`session/LogoutFlow.ts` relies on it while ACE's logout runs). `?portalfastexit=0` gives an arrival retail's timing back too, but the hold still wins there, as on origin/main.
  The 1 s tunnel zoom-out, the 1 s world zoom-in, the roll and the sounds are retail's. The hold (GPU warm and arrival ring) also stays: without
  it the fade-out's first world draw links every remaining program in one frame (PERF.firefox-cover-compile-stall). Its binding caps are the
  ring's 4.5 s deadline and the 6 s `WORLD_READY_CAP_MS`; `TELEPORT_ANIM_WARM_HOLD_MAX_TIME` (30 s) is only the absolute backstop.
  LoginComplete goes out when the animation ends, so ACE keeps the player hidden and unable to act for that much less time too.

## Tests

- A full `npm test` on a CLEAN `origin/main` already fails about 51 files, because upstream's reference
  fixtures are not in the public tree. Never read a red full run as your regression: build a baseline in a
  THROWAWAY worktree at the same base, run it, and compare the failing-file SETS (not the counts - the JSON
  reporter's suite count differs from the console's file count).
- Never `git stash` to get a baseline: the stash stack is shared across worktrees and other sessions.
- Mutation-test in the worktree itself: back up the file with `cp`, mutate, run the test, restore by copy (never
  `git checkout`). Do not use a scratch copy with a symlinked `node_modules` for it: the `@ac/*` workspace links
  in `node_modules/@ac/` are relative (`../../packages/<name>`), so through a symlinked `node_modules` every
  `@ac/*` import resolves to the ORIGINAL worktree's source, and a mutation made in the copy is never loaded.
  The test then passes and the mutation reads as "survived" (or a missing-wiring check reads as proven) for the
  wrong reason. A scratch copy is valid only with its own `npm ci`.
- Every vitest run passes a machine-wide lock and a free-memory gate (`tests/_harness/suite-guard.ts`), so
  even a single-file run can wait behind another session's full run. `ACJS_TEST_LOCK=0` skips both; use it
  only for targeted single files, never for full runs on a shared machine.
  The lock is not a queue: a waiting run polls once a second with no deadline (the wait loop in `suite-guard.ts`), so a
  `timeout` around `npm test` counts the wait too. Two agents on dreamweave-web#205 and #213 (2026-12-04) each
  lost full runs to exit 124 right after getting the lock, after waiting about 45 minutes. Budget a full run as
  wait plus run, or check `/tmp/acjs-vitest.lock/owner.json` first (it carries `scope`, `budgetSec`, `expectedEndAt` and `budgetAnchor`; the wait line prints them. `ACJS_TEST_BUDGET_SEC=<secs>` declares a budget counted from lock acquisition; otherwise the soonest wrapping `timeout <secs>` is detected on Linux and counted from its own start, so its wait is included. Budgets outside (0, 7 days] read as unknown). When the full baseline cannot get the lock,
  rerun only the branch's failing files at the base commit: an identical failing set there is the comparison.
- `mountGameUI()` replaces the global `Event` with happy-dom's, so dispatch `new H.win.Event(...)`, not a bare
  `new Event`. A test that focuses `#chat-input` (for example through `startTell`) must blur it in `afterEach`:
  a focused entry silently disables `CameraController` key handling and keyboard-field guards in later tests
  [obs dreamweave-web#213 friction reports].
- `tests/verify-test-suite-hygiene.ts` forbids NEW tests that read `packages/**/*.ts` source text (existing
  ones are grandfathered in `tests/source-grep-baseline.json`, which may only shrink). Source-pin tests are not
  available for new work: to make wiring in `main.ts` testable, extract the logic into a function and call it.
- After moving code out of `main.ts` or `GameUI.ts`, run `tests/verify-orphan-imports-dropped.ts` locally before
  pushing: it fails on any import the move left unused, and `tsc --noEmit` does not catch that
  [obs dreamweave-web#227, CI test (1) on 14f02ba1]. It is a vitest file, so run it with
  `npx vitest run tests/verify-orphan-imports-dropped.ts`; `npx tsx` on it fails with `__dirname is not defined`
  (`tests/verify-orphan-imports-dropped.ts:18`) [obs `npx tsx tests/verify-orphan-imports-dropped.ts`, 2026-12-05].
- `tests/verify-no-random-in-gameplay.ts` scans source lines for `Math.random`, so even a COMMENT containing
  that token trips it outside the approved directories.
- `tests/verify-bridge-egress.ts` "late reply to an earlier socket" is timing-sensitive under load; rerun it
  alone before treating it as a regression.
- A new worktree has no `node_modules`: run `npm ci` in it first.
- The pre-push hook's `tsc -b` does not need a local install: `bash tools/sim-tsc.sh [<rev>]` (in the background)
  type-checks the committed tree on the sim queue and records the pass by tree, and the hook then skips its local
  run for a pushed commit with that exact tree (owner, 2026-12-12). Commit first; a later commit needs a new run.
- To run tests on another PC through the sim queue, use `tools/sim-vitest.sh`: it finds the dats on whichever machine
  runs it (`$ACJS_DAT_DIR`, then `/mnt/c/Turbine/Asheron's Call`, then `~/ace-dats`; exit 3 if none), runs `npm ci` when
  `node_modules` is missing, sets `ACJS_TEST_LOCK=0`, and prints `VITEST_EXIT=<code>` last (`--tsc` runs
  `npx tsc -p . --noEmit` and prints `TSC_EXIT=<code>`). Check the skipped count in the vitest summary: tests that resolve `../dat` directly still skip remotely, so `VITEST_EXIT=0` does not prove dat tests ran. Leave `--machine` off:
  `sim run --class work --caps node --mem 1 --budget 20m --source worktree:<path> --repo dreamweave-web --label <x> -- bash tools/sim-vitest.sh tests/verify-foo.ts`.
  `--mem 1` covers one light test file; give a heavy happy-dom file `--mem 2`, and several files about 1 GB per worker (vitest runs up to 4).
- A new worktree also has no `dat/` (gitignored), and tests that need the game files then SKIP rather than
  fail, so a run can report green without having tested anything. `ACJS_DAT_DIR` covers only the tests that
  open dats through `tests/_harness/dat.ts` (`dataPath`); many older tests resolve `../dat/...` directly.
  For a run that must exercise them, symlink `dat` in the worktree root to a dat folder (in WSL,
  `ln -sfn ~/ace-dats dat`), compare the skip count against a run without it, and remove the link afterwards.
  Keep the `-n`: a plain `ln -s ~/ace-dats dat` run a second time, with `dat` already linked, follows the link
  and creates a self-loop `~/ace-dats/ace-dats` inside the shared dat folder. Vite's file watcher then dies on
  ELOOP the moment any worktree serving a `dat` link to that folder starts, so the dev page never opens
  [obs 2026-12-05: `~/ace-dats/ace-dats -> ~/ace-dats` dated Dec 4, and the Vite log's ELOOP stat on
  `dat/ace-dats/ace-dats/...`]. Remove the `dat` link before serving Vite from a worktree.
  `ACJS_DAT_DIR` must name the folder that holds `client_portal.dat` itself (in WSL, `~/ace-dats`), not a folder
  containing `dat/`: `dataPath` strips the `dat/` segment (`tests/_harness/dat.ts:53`), so a wrong value skips
  the DAT tests and the run still prints passed [obs PR #124 review].
- Some tests call a `PreviewFigures` method on a hand-built `this` (`PreviewFigures.prototype.<method>.call({...}, ...)`). When
  such a method starts reading a new field or calling a private helper, those stubs throw, and the preview controller
  turns the throw into an `unavailable` status that a weak assertion can miss. Before changing a `PreviewFigures`
  method, grep `tests/` for `PreviewFigures.prototype.` and update every stub.

- Test data for code that reads what a toolchain or runtime produces (source maps, V8 CPU profiles, DevTools
  traces, OS command output, frame timings) must be generated by that toolchain or runtime, or copied verbatim
  from a real run, never written by hand to match the code's own assumption. A hand-built fixture encodes the
  same misunderstanding as the code, so both agree and the test passes on a bug: a source-map fixture put V8's
  column on `function` while real V8 reports the parameter-list `(`, and the symbolicator passed its test while
  mis-naming most functions in a real bundle [obs PR #175 review]. And make the test fail when its data is
  trivial: a "realistic" frame-time fixture whose sessions all landed in one 16.7 ms vsync step gave a noise
  floor of 0, so its A/A check passed without measuring anything until an assertion that the floor is above 0
  was added [obs PR #176 review].
- DOM event traps (2026-12-04, dreamweave-web#182): a capture-phase `blur` listener on `window` also fires
  for every element's blur (the chat input losing focus to a click), so check `ev.target === window` when
  you mean the window itself. Node's own `EventTarget` ignores the capture flag in
  `removeEventListener(type, fn, true)`, so the listener stays attached. Test listener wiring on a happy-dom
  document (`tests/_harness/dom.ts`), not a bare `EventTarget`.

- Vitest does not typecheck. A test fake that passes vitest can still fail `npx tsc -p tsconfig.json --noEmit`
  (a Veil fake worker hit TS2339 this way, 2026-12-02), so run the typecheck before every commit.
- A test fake for a queue, gate or session object must carry the same callback wiring `main.ts` gives the
  real one (for the session gate's `GatedEventQueue`: `gateFor`, `passThrough`, `beforeRelease`, `afterRelease`). A fake that leaves a hook out can
  pass for the wrong reason: a HUD-first reset test passed with no `afterRelease` on its `GatedEventQueue`
  while the real wiring could strand the login, and only a reviewer probe on the real queue caught it
  (PRs #84 and #85, 2026-12-01). Prefer the real `GatedEventQueue` with a fake scheduler over a hand-rolled queue.
- Vitest never compiles GLSL, and `tests/_harness/glslEval.ts` evaluates single helper functions only. To compile an
  Enhanced patch's real shaders, run `timeout -k 30 300 npx tsx tools/glsl-compile-check.ts` (`--provider <id>`,
  `--list`, `--browser auto|playwright|windows`, `--timeout-ms <n>`, default 120000). It captures the exact sources
  three.js uploads through the stub renderer, compiles and links them in a headless, muted browser on SwiftShader
  (Playwright Chromium if installed, else Windows Chrome or Edge through WSL interop), and adds a broken control that
  must fail naming its undeclared identifier: the water provider prints `46/46 passed` (45 programs plus the control).
  Exit 0 all passed; 1 a program failed, the control compiled or failed for another reason, a result was missing, or
  no WebGL2; 2 bad arguments, an unknown provider, no program, no browser, or the browser run failed or hit
  `--timeout-ms`. On a timeout, SIGINT or SIGTERM a Windows browser is stopped and its `%TEMP%\glsl-check-*` folder
  removed, which takes a few seconds, so keep the outer `timeout -k` grace at 30 s. A new patch family adds a provider
  to `PROVIDERS` in that file. Its pure parts and exit codes have a selftest: `npx tsx tools/glsl-compile-check.selftest.ts`.
- Perf checks follow the tiered standard in `docs/performance-budgets.md` ("Perf testing standard"): every
  renderer/world/streaming/gfx PR runs `npx tsx tools/draw-census.ts --acgl2 --check` (the acgl2 census: what the @ac/acgl2 core draws for the Holtburg rows (per preset), against `tests/fixtures/draw-census/baseline-a9b4-acgl2.json`; the three.js census is retired because three no longer draws the world; `bash tools/sim-draw-census.sh --acgl2 --check` runs it on the sim queue); a
  live run happens only when the cost is of a kind the census cannot see, using that section's one-line table, in
  its own worktree and account, in the background with a time budget; the full `measure-perf --ratchet` and
  `perf-soak` run once per batch, not per PR.
- Overnight perf experiments follow `docs/perf-lab.md`: a backlog entry needs cost evidence (an ablation, profile
  or phase result, never a count), each candidate is built and reviewed in its own worktree, `tools/perf-lab.ts
  night` measures queued candidates through `perf-ab` one at a time, and the owner accepts or rejects each card from
  the morning report. Never wrap a perf-lab or perf-ab run in `flock`: the live children take the lock themselves.
  The alt PC (a standard user in Windows session 0 over SSH) runs the same lab with `PERF_HOST=alt`: its own preflight
  readings, a GPU-busy gate, a floor-key GPU read through the browser, a crowd LAN allowance and `tools/perf-edge.ts`
  (`docs/perf-lab.md` section 6). The mode is never detected.
- Some gfx code budgets its per-frame work by wall time (the horizon ring builds against a 2 ms budget), so a
  Node render of the same scene is not deterministic unless the clock is virtual: two draw-census runs differed by
  1-2 `dw-horizon-sector` draws until `tools/lib/draw-census-lib.ts` replaced `performance.now` during a run [obs
  draw-census build, 2026-12-03]. Any new Node tool that renders and compares counts needs the same clock.
- happy-dom does no hit-testing, so a test that calls `dispatchEvent` cannot see a CSS `pointer-events` bug.
  `LayoutRenderer` sets `pointer-events: none` on its root and on every DAT element
  (`packages/renderer/src/ui/LayoutRenderer.ts:825`, `:1652-1659`), and the value is inherited: anything built by hand
  inside a DAT pane must set `pointerEvents: 'auto'` on its own root, as retail's map `contentArea` does. Pin it with
  a stub pane carrying `none` and assert the nearest ancestor with a non-empty value is `auto` [obs world map panel
  review, dreamweave-web worldmap-panel 8d063ec2: every control was dead in headless Edge, all tests green].
- On the real host `AgentHost.self()` is the last SENT movement frame (`main.ts:19048-19050`, `movementSync.lastSentFrame`),
  not where the body is: `MovementSync.shouldSendPositionEvent` (`packages/renderer/src/network/MovementSync.ts:224-234`)
  sends at most once a second within a cell, so `self()` can lag a run by up to about a second (4-11 m). Code that
  judges distance, arrival or steering must read the live body (`AgentHost.bodyPosition`, `main.ts:19356`; in
  AgentApi, `liveMe()` at `packages/renderer/src/agent/AgentApi.ts:16092`), never `self()` or `me()` [obs
  dreamweave-web#257: Patrol ran 4-11 m past every point and turned back because `walkTo` judged arrival from `self()`].
- A test or sim that models where `self()` is must drive the real `shouldSendPositionEvent`, including the timer
  restart on every key press or release (`MovementSync.ts:691`, `sendMoveToState` sets `lastSentTime` without moving
  `lastSentPosition`) and the immediate send on a cell change. A free-running 1 Hz timer understates the lag after a
  stop and hides the bug [obs dreamweave-web#257 review: two findings were invisible to the first `patrolSim`
  for this reason; `tests/_harness/patrolSim.ts:61` now drives the real rule].

## Privacy scan

This repository is PUBLIC, so every push is scanned for the owner's private details. `tools/githooks/pre-push`
runs `tools/privacy-scan.mjs` first, on every pushed ref, over what the push ADDS: the lines (each new commit, and
the net diff; a file git calls binary is scanned as text), the message of every new commit, the path of every file
added or renamed to, the author and committer identity of every new commit, annotated tag messages and ref names.
Commits already on `origin/main` are never scanned, and the net diff starts at the merge-base with it, so a branch
rebased onto (or merged with) a main that carries old matches is judged by its own content. A UTF-16 file is scanned
with its NULs stripped as well. Rules live in `tools/privacy-scan-lib.mjs`. Every pushed ref, new or existing, is also not charged for commits the pushed
remote's branches already have: it scans `git rev-list <head> --not <old tip's merge-base> origin/main <tips>` and
takes the net diff against the server-side boundary commits (reporting only what every one of them shows), so a
branch cut from, or a ref fast-forwarded to a merge of, a long-lived remote side branch (`acgl2`, `acgl2-pick`) is
judged by its own commits, not by that branch's history, which is public already. A leak an earlier, overridden
push already published is therefore not read again. The tips come from `git ls-remote --heads <remote>` (those
present locally; one call per push, the existence check is one `cat-file --batch-check`), not from the local
remote-tracking refs: a branch deleted or force-pushed on the server (a purged leak) would otherwise stay "public"
in a stale local `origin/<branch>`. The tips go to git on stdin, not on the command line. If ls-remote fails, the
scan prints one line and falls back to the old-tip merge-base (a new ref: the merge-base with `origin/main`), which
reads more; under `DREAMWEAVE_PRIVACY_NO_FETCH=1` it uses the local tracking refs.

- **Layer A (committed, generic):** personal home paths (`/home/<user>`, `/Users/<user>`, `C:\Users\<user>` in
  single, double and forward-slash form, plus the Git Bash `/c/Users`, Cygwin and `\\wsl$\...\home\<user>`
  spellings), RFC 1918 IPv4 literals and email addresses. Placeholder users (`user`, `you`, `jdoe`, `example`,
  `runner`, one-letter names, system folders), the exact documented example addresses listed in the lib
  (`192.168.1.50`, `10.0.0.1`...), `@example.com`, `git@github.com` and noreply addresses pass. A documented value in
  file CONTENT that must look real takes `privacy-scan: allow <the exact value>` on the same line; it waives only the
  whole values it names (tokens separated by spaces or commas; prose after the marker covers nothing), and never in
  a commit message or file name. Layer A does not read commit identities in CI.
  Known limit: a large compressed binary is scanned as text and can produce a stray email-shaped hit (about one
  per 15 MB of random bytes, none in this tree's real images and fonts); a waiver cannot live inside a binary, so
  the only exit is the one-off override.
- **Credentials (Layer A, no personal file needed):** a credential written as a value is flagged on added lines AND
  inside gzip files. Shapes: `name=value`, a colon or spaced equals between name and value, an `Authorization` header with a Bearer or Basic value, a
  URL-encoded `name%3Dvalue`, `"name": "value"` in JSON (also JSON escaped inside a string, `\"name\":\"value\"`), with
  quoted values holding any character, and values of one character. Names: `password`, `passwd`, `passphrase`, `pwd`,
  `secret`, `token`, `auth`, `authorization`, `authentication`, `auth_cookie|token|key|secret|header|code`, and `api|access|secret|private|signing|master|encryption`
  `key`, with any prefix (`DB_PASSWORD`, `access_token`, `client_secret`) and a `_hash`/`_value` suffix. Both lists are
  exported (`CRED_NAMES`, `CRED_KEY_KINDS`) and pinned against trace-redact's `SECRET_NAMES` in both directions by a
  test; the scanner is `.mjs` and cannot import the `.ts`. A bare `key` and a bare `pass` are out on purpose (`cacheKey`,
  `PASS=FAIL`); identity names (`account`, `user`, `login`) are not credentials on their own. Passes: an empty value,
  `REDACTED`, `<...>`, `***`, `xxx`, `${VAR}`/`$VAR`, `…`, type words (`string`, `number`), client string-table ids
  (upper-case `ID_...`), Chrome `SyncToken`/`sync_token` fields (word or camel boundary only), a `? 'password' : 'x'`
  ternary, and, in CODE files only, a bare value after a SPACED separator that has no digit or symbol in it
  (a type annotation, a call or a member access). In data files (`.md .json .jsonc .yml .yaml .env .ini .toml .txt .conf .cfg`,
  `.env*`, `Config.js`/`settings*.js`) a bare word is a value: a letters-only password after a colon is a hit. Also names `auth_cookie`,
  `authentication`. A hit prints the name, plus 3 characters
  of a value of 8 or more; a shorter value is never echoed. Fix: write `REDACTED`, move the secret to local config or
  an environment variable, or (a fixture that needs a fake one) build it from pieces or put
  `privacy-scan: allow <name>=<value>` on the line (works for every shape; the quoted JSON spelling is accepted too; not
  inside a gzip file). A lab game account's password is a real credential. `--history` runs this rule too, without the
  waiver.
- **Gzip files:** every file the range adds or modifies that ends in `.gz`, or that git calls binary and starts with
  the gzip bytes `1f 8b` (so a renamed one is still caught), is unpacked (64 MB cap, `DREAMWEAVE_PRIVACY_GZ_MAX_BYTES`
  overrides it for tests; a gzip inside a gzip is unpacked again, three levels at most) and its text goes through
  Layer A, Layer B and the credential rule, per commit and on the net diff, reported as `<path> (gzip):<line>`. A file
  that is over the cap, nested deeper, or not valid gzip (an LFS pointer, say) is a finding (`[gzip]`), never a silent
  pass: regenerate it with the secrets redacted BEFORE compressing (`tools/slice-trace.ts` does). A waiver cannot live
  inside a gzip file. Other archives (`.zip`, `.tgz`) are not unpacked. `--history` also unpacks them.
  The diff scan alone cannot see inside compressed content, which is how a trace fixture once carried a lab password.
- **Layer B (personal, never in the repo):** extended regexes, one per line (`#` comments, case-insensitive,
  JavaScript syntax with `[[:digit:]]`-style classes and `\<` `\>` word edges translated; `(?i)` is not supported),
  read from `$DREAMWEAVE_PRIVATE_PATTERNS`, default `~/.config/dreamweave/private-patterns.txt` (keep it mode 600).
  A hit prints file:line and the matched text, never which pattern matched. A missing DEFAULT file skips Layer B with
  a one-line notice. Anything that would leave a pattern unenforced blocks the push (exit 2, naming the line
  NUMBER only): an unreadable file, a missing file at an explicit `$DREAMWEAVE_PRIVATE_PATTERNS`, an invalid, empty-
  matching or zero-width pattern. Never copy a value from that file into the repo, a test, a doc or a spec.
- **CI:** the `privacy-scan` workflow (a workflow of its own, so docs-only PRs are scanned too) runs Layer A on
  every PR, with the scanner taken from the BASE branch so a PR cannot weaken its own check. Only the PR that adds the
  scanner (base has none) judges itself, with a printed BOOTSTRAP notice; any other PR on a base without a scanner
  fails. Editing `privacy-scan.yml` itself is still a reviewed change, and the check only blocks a merge once it is
  marked required in the branch settings.
- **Rewritten history:** the hook first refreshes `origin/main`, and refuses a ref that shares no history with it:
  that branch was built before a history rewrite, and pushing it would bring the old commits back. Rebase it onto the
  new main. A failed refresh, a shallow clone or a missing `origin/main` exits 2, because the check would prove
  nothing; `DREAMWEAVE_PRIVACY_NO_FETCH=1` accepts a stale or missing `origin/main` (no refresh, no rewrite check).
  The push that rewrites main itself needs the override.
- **Your commit identity is scanned, and the owner's usual one is refused.** The author and committer name and email of
  every pushed commit go through Layer A (email) and Layer B. Set this repository's identity to the GitHub noreply
  address once: `git config user.name <github login>` and `git config user.email <id>+<login>@users.noreply.github.com`
  (the shared repo config covers every worktree). Commits already made under the old identity must be re-authored
  before they are pushed (`git rebase --exec 'git commit --amend --reset-author --no-edit' origin/main`); a
  `.mailmap` does not help because the scan reads the stored address. The override is a one-off, not a workaround.
- **Refused push:** fix the lines, or override once with `DREAMWEAVE_ALLOW_PRIVATE_PUSH=1 git push ...` (a loud
  warning lists every hit; say so in the report). A scan that itself fails (exit 2) or hangs (the hook allows
  `DREAMWEAVE_PRIVACY_TIMEOUT`, default 60 s, then exits 124) also blocks.
- Tests: `tests/verify-privacy-scan.ts`; its fixtures are invented and assembled at runtime, so keep new ones that way.

## Enhanced graphics (dreamweave/gfx)

- three.js sorts a mesh under a `THREE.Group` by the Group's own renderOrder first, and only then by the mesh's.
  Retail sky meshes sit under an inner gfxobj Group whose renderOrder is 0, so a new sky layer whose root is a
  Group carrying the dome's renderOrder sorts BEFORE the base sky box and is painted over. The Veil's root is a plain
  `Object3D` for this reason (`tests/verify-dreamweave-sky-veil.ts:374` pins it). The bug was invisible to every
  unit test and only showed in a live render-list dump [obs live gfx-ab runs, PR #92].
- A gfx-ab row comparing Classic with an effect cannot prove the effect draws when turning it on also hides
  something (the Veil hides the retail star dome, which alone changes ~74% of the sky frame). Prove it with a
  probe variant that recolours the effect's own output, as `tools/lib/gfx-ab-expect/sky.ts:44-48` does
  [obs live mutation runs, PR #92].
- gfx-ab PNGs are not comparable across runs: Classic differed by up to 48/255 between two runs. Compare variants
  inside one page task [obs live runs, PR #92].
- `verification/` holds tracked files. Clean up only `verification/gfx-ab/<label>`, never the whole folder
  [obs `git ls-files verification`].
- Live gfx-ab pixel A/B (`--mode ab`; the default mode is the per-effect cost tool, see `docs/performance-budgets.md` "Per-effect frame cost on acgl2") against a local stack, from a worktree with `node_modules` (WSL with the game server and the
  ws-tcp-bridge running on Windows):
  1. Check the bridge: `timeout 5 bash -c 'echo > /dev/tcp/127.0.0.1/9090'` (TCP only; the game's UDP 9000 is the server's).
  2. Serve this worktree: `VITE_ACJS_EDITION=dreamweave ACJS_VITE_NO_RELOAD=1 node node_modules/.bin/vite --port 3215 --strictPort`
     in the background; find its PID with `pgrep -f "vite --port 3215"`.
  3. Start Windows Edge headless on the real GPU and attach to it. Edge is `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`
     (`/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe` from WSL; there is none under `Program Files`)
     [obs `ls` of both, 2026-12-04]. Flags: `--headless=new --ignore-gpu-blocklist --use-angle=d3d11
     --mute-audio --remote-debugging-port=9345 --user-data-dir=<temp profile> --window-size=1280,800` plus
     `--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2`.
     An attached browser must carry `--mute-audio` itself (`tools/lib/game-session.ts:266`).
  4. `AC_BASE=http://localhost:3215/ AC_BRIDGE=ws://127.0.0.1:9090 AC_DW_FILES_DIR=<dat dir> npx tsx tools/gfx-ab.ts
     --mode ab --attach http://127.0.0.1:9345 --expect <table> --png --label <label>`, as a background command (a run takes about
     10 minutes). A good run logs `in world; renderer ANGLE (...)` naming the real GPU (`tools/gfx-ab.ts`, `in world; renderer`); exit 3 means an
     expect row failed. gfx-ab refuses to start (exit 2, before any browser or account) without `--attach` or `AC_ATTACH`,
     because a self-launched headless Chromium usually renders in software and, without `AC_BROWSER_PROFILE_DIR`, uses a temporary
     profile; `--own-browser` overrides that on purpose. `tools/perf-ablate.ts` reads the renderer itself (`tools/lib/perf-renderer.ts`: UNMASKED_RENDERER_WEBGL
     through the page's renderer, with the canvas size and DPR), logs `[perf-ablate] renderer ANGLE (...) (hardware), canvas WxH,
     dpr N` right after login, records it as `renderer` in `ablate.json` and prints it in the summary; a software rasteriser
     (SwiftShader, llvmpipe, Microsoft Basic Render Driver) is refused with exit 3 before the teleport.
     The first run on a fresh profile imports the game files first (about 23 s).
     Point `AC_DW_FILES_DIR` at a Windows copy of the game files and set `AC_DW_FILES_DIR_BROWSER` to the same folder
     in Windows spelling (`C:\...`). A WSL folder such as `~/ace-dats` reaches the attached Edge as a
     `\\wsl.localhost` path, and Edge reads every dat there as an empty file ("the file is empty"), so the import
     fails (`tools/lib/dw-game-files.ts:130-140` maps the path; the failure was seen in the run-hitch and framerate
     live runs, PRs #144 and #146).
     DreamWeave pages collect diagnostics (reporters, `framePhases`, per-event network diagnostics) only with `?diag=1`
     once PR #152 lands; the tool URL builders in `tools/lib/game-session.ts` add it unless the URL or a `--param`
     names `diag`, so a hand-built URL measures the player-shaped page with none of that data.
  5. Stop Vite and Edge by PID (Edge: the processes whose command line names the temp profile); leave a server and
     bridge you did not start running [obs live runs, PR #107].
- When several agents or sessions may use the live stack at once, every live session (Vite, Edge and the login) also:
  - runs inside `flock /tmp/dw-live-stack.lock <cmd>`, so only one holds the stack at a time;
  - checks that its Vite and Edge ports are free with `ss -ltn` before starting, and picks other ports if not.
    A `/dev/tcp` probe of a closed port can hang for minutes under WSL mirrored networking. A busy port means
    another session's Vite or Edge, and attaching to it drives that session's browser;
  - sets `AC_ACCOUNT_WAIT=600` (seconds), because the test accounts are locked per tool and exit 75 means another
    tool holds the account (`tools/lib/game-session.ts:42`); tools outside the stack lock still take accounts;
  - stops only the PIDs it started.
  Three agents and another session's agent collided on ports 3217/3218 and on both test accounts without these
  [obs PRs #118, #122, #124 friction reports, 2026-12-02].
- After changing a gfx-ab table, rerun every test file that imports it, not only the selftest: a moved control row
  failed `tests/verify-dreamweave-gfx-post.ts` while the selftest and the hygiene test passed [obs PR #124 re-review].
- A probe that renders part of the scene through a non-Scene root (`renderer.render(root, cubeCamera)`) sees only the
  lights under that root, so lit materials need light proxies there, and each one compiles a separate light-count
  program variant. It also draws `THREE.Points` at the FRAME's pixel size, so in a small target (the 16 px haze sky cube)
  every star sprite covers a large part of a face and the additive stars saturate it to near white. Leave point sprites
  out of such a probe [obs haze/probe.ts; night pale-band diagnosis, task-7 report, feat/far-haze].
- Fog set by SkyboxRenderer is only recomputed on its fog tick (about 0.8 s), and never while sealed or with distance
  fog off. An effect that extends the fog must put retail back itself when it lets go in those states
  (`SkyboxRenderer.restoreRetailFog`), and must keep the camera far plane past the fog actually shown, not past its own
  eased value [obs haze/index.ts; whole-PR review of feat/far-haze].
- To find a flicker, compare frame triples, not frame pairs. Score each screen cell on A-B-A: it differs from the
  frame before and the frame after while those two agree. A frame-to-previous difference is drowned by camera motion
  and missed the High water flicker that a three-frame cell score found. When an offscreen target (mirror, cube
  capture) feeds the frame, read the target itself back every frame and log a summary such as mean alpha: the
  water mirror's mean alpha swung between 21 and 179 on two frames with the same view, which located the cause in
  one run. That cause was a clip plane lying exactly on a surface (shore land at water height H, which the 2 m
  terrain height steps make common), so float rounding kept or cut whole triangles from frame to frame. Clip just
  off such a surface, as `WATER_MIRROR_CLIP_LIFT_M` does (`packages/renderer/src/dreamweave/gfx/water/mirror.ts:645`)
  [obs PR #172 live probe runs].

## Live runs: browser profile and character state

- Live runs reuse ONE persistent browser profile, named by `AC_BROWSER_PROFILE_DIR` (a folder; `openSession` in
  `tools/lib/game-session.ts` and `createRunProfile` in `tools/lib/temp-profile.ts` both read it). Never leave a
  profile in the system temp folder: a fresh profile per run re-imports about 1.8 GB of game files each time, and a
  few hundred leftover profiles (245, about 120 GB) once filled a disk [rec 2026-12-09 owner-side scan of one machine's temp folder].
  With the variable unset a tool uses a temp profile, prints one `[temp-profile]` line saying so, and deletes it on exit.
- A tool whose result depends on a FRESH profile (first-run or import screen, onboarding, chargen, a remembered world,
  a cold cache) passes `clean: true` (`createRunProfile` or the `openSession` / `enterWorld` options) and always gets a
  temp profile. When unsure, choose clean: it costs an import, nothing else. Perf reports record
  `profile: {mode: persistent|temp|attached}` (never a path), because warm and cold profiles measure differently.
- The game files are imported once per profile and per origin. A different dev-server port is a different origin and
  imports again, so keep one port per profile [rec one live run's log, 2026-12-09].
- One browser process per profile folder. Concurrent sessions each need their OWN persistent folder, never a shared one
  and never a temp one. A persistent folder carries a lock file naming the tool and pid: a second tool fails fast with
  a message to use its own folder, and a lock whose pid is dead is taken over. The temp-profile sweep never deletes the
  folder named by the variable or any folder holding the lock.
- A run that depends on character state passes `--require` (`tools/hitch-probe.ts`; the check is
  `tools/lib/required-state.ts`): `god`, `wielded:<item name>`, `level>=N`. The test account is shared and another tool
  can change god mode between two runs: seven runs once measured a level 1 character that died in 25 s because an
  `@ungod` had arrived minutes earlier [rec one perf-lab run, 2026-12-09]. The check reads the page once (a null or zero
  read, or a not-yet-wielded item, is polled for up to 5 s first), repairs only `god` (one `@god`, never on a null read),
  and a run that is still not in the state exits 8 without measuring. `--require god` deliberately LEAVES the character
  in god mode and owes no `@ungod` (it writes no god-owed marker; owner ruling 2026-12-09). Other tools' god / ungod
  behaviour is not ours to block.
- A live tool that does not enter the world through `enterWorld` (`tools/lib/game-session.ts`) owes its two side jobs
  itself: launch the browser through `openSession` so the persistent profile and its lock apply, and call
  `importDreamWeaveFilesIfRequested` after the first page load. Without the import a fresh profile sits on the
  first-run screen until the tool times out [rec dreamweave-web #424 review, finding F1].
- The sim manager's page (`AC_BASE` under a grant) is a PLAYER build. A tool that needs the agent test build
  (`ACJS_AGENT_TEST_BUILD=1`, see `docs/agent-play.md`) is submitted with `--no-page` and serves its own page; with the
  manager's page it sees `acjs-agent=off` [rec 2026-12-12 sim dry run of tools/playtest/phase0-gate.ts, exit 3].
  Sim stacks have no game server of their own: they all talk to the owner's local ACE, so a run that needs new server
  code waits for the owner's server to be rebuilt.

## Shell

- `pkill -f <pattern>` from an agent's Bash tool can match and kill its own shell. Kill by PID.
- Mutation-test with a script that asserts the target text occurs EXACTLY ONCE before replacing it: a `sed` pattern
  that silently matches nothing produces a false "still green", and text that also occurs elsewhere mutates the
  wrong copy (a #101 review mutated the no-slicer `drain()` loop instead of `dispatchQueued` and reported a false
  survivor, 2026-12-02). Count a nonzero exit with no FAIL lines as a broken mutation, not a survivor.
- A force-push to a PR that is ready for review can start NO CI run at all (#103 and #104, 2026-12-02, twice in a
  row; a close and reopen did not help). After any force-push, poll `gh pr checks <n>` until checks appear; if none
  appear within 5 minutes, push an empty commit to the branch. Do not detect runs with `actions/runs?head_sha=`,
  which returned 0 even for a completed run, and do not read a `gh pr checks --watch` that exits on "no checks" as a pass.

## Deploy

Deploying is owner-only. The compose services (`dw-relay`, `dw-web`), Caddy vhosts and the ACE side
(`Server.Network.TrustedProxyAddresses`) are documented in the ACE repo at `deploy/webclient/README.md`.
