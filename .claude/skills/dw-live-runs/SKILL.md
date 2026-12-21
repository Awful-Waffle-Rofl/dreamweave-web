---
name: dw-live-runs
description: Use when running or scheduling a dreamweave-web live tool against a game server - gfx-ab, perf-ablate, hitch-probe, perf-lab, playtest - or choosing its browser profile, ports, accounts or required character state
---

# Live runs

## Browser profile and character state

- **One persistent profile.** Live runs reuse ONE persistent browser profile, named by `AC_BROWSER_PROFILE_DIR` (a folder; `openSession` in `tools/lib/game-session.ts` and `createRunProfile` in `tools/lib/temp-profile.ts` both read it). Never leave a profile in the system temp folder: a fresh profile per run re-imports about 1.8 GB of game files each time, and a few hundred leftover profiles (245, about 120 GB) once filled a disk. With the variable unset a tool uses a temp profile, prints one `[temp-profile]` line saying so, and deletes it on exit.
- **Fresh-profile tools.** A tool whose result depends on a FRESH profile (first-run or import screen, onboarding, chargen, a remembered world, a cold cache) passes `clean: true` (`createRunProfile` or the `openSession` / `enterWorld` options) and always gets a temp profile. When unsure, choose clean: it costs an import, nothing else. Perf reports record `profile: {mode: persistent|temp|attached}` (never a path), because warm and cold profiles measure differently.
- **One origin per profile.** The game files are imported once per profile and per origin. A different dev-server port is a different origin and imports again, so keep one port per profile.
- **One browser process per profile folder.** Concurrent sessions each need their OWN persistent folder, never a shared one and never a temp one. A persistent folder carries a lock file naming the tool and pid: a second tool fails fast with a message to use its own folder, and a lock whose pid is dead is taken over. The temp-profile sweep never deletes the folder named by the variable or any folder holding the lock.
- **Character state: pass `--require`** (`tools/hitch-probe.ts`; the check is `tools/lib/required-state.ts`): `god`, `wielded:<item name>`, `level>=N`. The test account is shared and another tool can change god mode between two runs (seven runs once measured a level 1 character that died in 25 s after an `@ungod`). The check reads the page once (a null or zero read, or a not-yet-wielded item, is polled for up to 5 s first), repairs only `god` (one `@god`, never on a null read), and a run that is still not in the state exits 8 without measuring. `--require god` deliberately LEAVES the character in god mode and owes no `@ungod` (it writes no god-owed marker; owner ruling). Other tools' god / ungod behaviour is not ours to block.
- **Sim manager page is a PLAYER build.** The sim manager's page (`AC_BASE` under a grant) is a PLAYER build. A tool that needs the agent test build (`ACJS_AGENT_TEST_BUILD=1`, see `docs/agent-play.md`) is submitted with `--no-page` and serves its own page; with the manager's page it sees `acjs-agent=off` (sim dry run of `tools/playtest/phase0-gate.ts`, exit 3). Sim stacks have no game server of their own: they all talk to the owner's local ACE, so a run that needs new server code waits for the owner's server to be rebuilt.

## Live gfx-ab pixel A/B

`--mode ab` (the default mode is the per-effect cost tool, see `docs/performance-budgets.md` "Per-effect frame cost on acgl2") against a local stack, from a worktree with `node_modules` (WSL with the game server and the ws-tcp-bridge running on Windows):

1. Check the bridge: `timeout 5 bash -c 'echo > /dev/tcp/127.0.0.1/9090'` (TCP only; the game's UDP 9000 is the server's).
2. Serve this worktree: `VITE_ACJS_EDITION=dreamweave ACJS_VITE_NO_RELOAD=1 node node_modules/.bin/vite --port 3215 --strictPort` in the background; find its PID with `pgrep -f "vite --port 3215"`.
3. Start Windows Edge headless on the real GPU and attach to it. Edge is `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` (`/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe` from WSL; there is none under `Program Files`). Flags: `--headless=new --ignore-gpu-blocklist --use-angle=d3d11 --mute-audio --remote-debugging-port=9345 --user-data-dir=<temp profile> --window-size=1280,800` plus `--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2`. An attached browser must carry `--mute-audio` itself (`MUTE_ARGS`, `tools/lib/game-session.ts:416`).
4. `AC_BASE=http://localhost:3215/ AC_BRIDGE=ws://127.0.0.1:9090 AC_DW_FILES_DIR=<dat dir> npx tsx tools/gfx-ab.ts --mode ab --attach http://127.0.0.1:9345 --expect <table> --png --label <label>`, as a background command (a run takes about 10 minutes). A good run logs `in world; renderer ANGLE (...)` naming the real GPU (`tools/gfx-ab.ts`, `in world; renderer`); exit 3 means an expect row failed. gfx-ab refuses to start (exit 2, before any browser or account) without `--attach` or `AC_ATTACH`, because a self-launched headless Chromium usually renders in software and, without `AC_BROWSER_PROFILE_DIR`, uses a temporary profile; `--own-browser` overrides that on purpose.
   - `tools/perf-ablate.ts` reads the renderer itself (`tools/lib/perf-renderer.ts`: UNMASKED_RENDERER_WEBGL through the page's renderer, with the canvas size and DPR), logs `[perf-ablate] renderer ANGLE (...) (hardware), canvas WxH, dpr N` right after login, records it as `renderer` in `ablate.json` and prints it in the summary; a software rasteriser (SwiftShader, llvmpipe, Microsoft Basic Render Driver) is refused with exit 3 before the teleport.
   - The first run on a fresh profile imports the game files first (about 23 s). Point `AC_DW_FILES_DIR` at a Windows copy of the game files and set `AC_DW_FILES_DIR_BROWSER` to the same folder in Windows spelling (`C:\...`). A WSL folder such as `~/ace-dats` reaches the attached Edge as a `\\wsl.localhost` path, and Edge reads every dat there as an empty file ("the file is empty"), so the import fails (`browserDirFor`, `tools/lib/dw-game-files.ts:133-140`, maps the path).
   - DreamWeave pages collect diagnostics (reporters, `framePhases`, per-event network diagnostics) only with `?diag=1`; the tool URL builders in `tools/lib/game-session.ts` add it unless the URL or a `--param` names `diag`, so a hand-built URL measures the player-shaped page with none of that data.
5. Stop Vite and Edge by PID (Edge: the processes whose command line names the temp profile); leave a server and bridge you did not start running.

**gfx-ab PNGs are not comparable across runs** (Classic differed by up to 48/255 between two runs). Compare variants inside one page task.

## Several agents or sessions on the live stack

Every live session (Vite, Edge and the login) also:

- runs inside `flock /tmp/dw-live-stack.lock <cmd>`, so only one holds the stack at a time (through the sim queue, submit it as `sim submit --class batch|exclusive`);
- checks that its Vite and Edge ports are free with `ss -ltn` before starting, and picks other ports if not. A `/dev/tcp` probe of a closed port can hang for minutes under WSL mirrored networking. A busy port means another session's Vite or Edge, and attaching to it drives that session's browser;
- sets `AC_ACCOUNT_WAIT=600` (seconds), because the test accounts are locked per tool and exit 75 means another tool holds the account (`tools/lib/game-session.ts:51-56`); tools outside the stack lock still take accounts;
- stops only the PIDs it started.
