# Perf lab: the Claude experiment loop

How a Claude session turns a measured cost into an overnight experiment the owner accepts or rejects in the morning. The tools are described in `perf-lab/README.md`; the statistics and owner decisions are in `docs/superpowers/specs/2026-12-03-perf-lab-plan.md`. This file is the procedure.

## 1. A hypothesis starts from a measured cost

Counts are not costs. A backlog entry (`perf-lab/backlog.json`) needs `evidence` that cites a cost (`backlog check` only checks that evidence is present; the session adding the entry, and its reviewer, check that it cites a cost): a `perf-ablate` row, a symbolicated profile, or a FramePhaseTimer phase, by its result path. A draw count, an object count or a census row is context, never evidence on its own.

Before adding an entry, run `npx tsx tools/perf-lab.ts ledger check <id|text>`. It searches both `perf-lab/ledger.d/` and `perf-lab/backlog.json`. Exit 3 means the idea was already shelved or rejected (a ledger decision, or a backlog entry with status `shelved`); read the prior entry. Exit 4 means a backlog entry (idea, queued or done) already holds it, and `--retry` does not lift it; its id, status, branch and PR are printed. For idea or queued, extend that entry instead of filing a duplicate. For done, the idea was already built and measured (see its PR and ledger verdict); file a new one only with a reason the earlier run did not have (`retryWhy`). An unreadable `backlog.json` exits 64. Retry it only with a reason the earlier run did not have, recorded as `retryWhy`.

## 2. Build the candidate

One engineer per hypothesis, in its own worktree, on branch `perf/<id>` from `origin/main`. Before the candidate is queued:
- `npx tsc -p tsconfig.json --noEmit`, the vitest files the change touches, and `draw-census --check` all pass;
- `code-reviewer` has reviewed the diff;
- the entry gets `status: queued`, `branch` and `base` (the `origin/main` sha it was built from).

A `fidelity: tradeoff` entry (anything that changes what the player sees beyond the pixel floor) is measured like any other, but never becomes a PR from the loop: it becomes a proposal card for the owner.

A scene that needs objects the world does not have (a crowd of NPCs for an animation experiment) gets them from the scenario, not from a hand-run `@create`: `population.spawn` in `perf-lab/scenarios/<name>.json` (see "Spawned crowds" in `perf-lab/README.md`; the example is `crowd-npcs`). The perf tools create the objects on the LOCAL server through the perf account's admin commands, confirm each arrived, and remove them at the end of the run. A session that finds leftovers (a run that died) runs `npx tsx tools/perf-world-reset.ts --crowd <name>` (deletes the ledger's guids; `--sweep` for every crowd-wcid object near the spot). The tools refuse a non-local target, with no override, judged twice: the game URL before the login, and the bridge the page really connects to (so an attached Edge is fine) before the first command. Never point this at stage or prod.

## 3. Night

`npx tsx tools/perf-lab.ts night --dry-run` first, then `night` as a background call. It prints its deadline and refuses a window longer than 14 hours (for example a 15:00 start with the default `--until 07:00`) unless given `--yes`. It runs one candidate at a time through `perf-ab`, never starts one whose 35 minute budget overruns `--until`, and waits and retries when preflight skips (the owner is at the PC, a game session is open, or acclient.exe is running). Never wrap it in `flock` and never run another live tool beside it.

Before the first candidate the night builds any missing A/A floor: one `perf-ab --aa` run per distinct (base, scenario) of the candidates it will run. A floor that is already complete costs seconds; a missing or stale one is built within the 70 minute `--aa` budget, and the plan charges every floor step that worst case against `--until`. A floor that fails or stays short re-queues that scenario's candidates ("no floor") while the others still run. `--no-floors` skips the step. A night that includes a spawning scenario (`crowd-npcs`) is launched with `PERF_CROWD_KEEP=1`, so the crowd is spawned once instead of per session, and the morning runs `npx tsx tools/perf-world-reset.ts --crowd crowd-npcs` to remove it.

The crowd cleanup is a live tool, so it runs under the same preflight, and it must run WITH the night's attached Edge: `AC_ATTACH=http://127.0.0.1:9345 npx tsx tools/perf-world-reset.ts --crowd crowd-npcs` (or `--attach http://127.0.0.1:9345`), before that Edge is closed. Its preflight takes the attached Edge's port (and the port of `AC_BASE`) off the busy-port list, like perf-ablate does; without an attach setting the port stays on the list, so a stranger's Edge on 9345 still skips the run, and the tool would launch its own browser, which fails in WSL (the 2026-12-04 launcher's crowd cleanup ran with the Edge up but without the exemption and exited 10 on "port(s) already listening: 9345"). In a launcher script the order is: night, then the crowd cleanup with `AC_ATTACH` still set and the Edge still running, then the report, then stop the Edge.

Preflight's idle minimum is 1200 s (20 minutes without Windows input), so a night never runs beside the owner. For an owner-present daytime A/B (the owner is at the PC but not playing in the game and not using the GPU), set `PERF_IDLE_MIN_SECS=<seconds>` for that one command: for example `PERF_IDLE_MIN_SECS=0 npx tsx tools/perf-ab.ts --base <rev> --cand <rev> --scenarios town-40fps`. It must be a non-negative number; empty, text, a negative number or `Infinity` stops the run with an error (an unset or mistyped value never becomes "no check"). Every other preflight check still runs (an open game session, `acclient.exe`, busy ports), and each preflight logs `idle minimum N s from PERF_IDLE_MIN_SECS` when it is in force. perf-ab, perf-ablate (unless `--attended`) and perf-world-reset check the value once at start and exit 64 or 2 on a bad one before any lock is taken. `perf-lab night` refuses to start while the variable is set at all (even a valid value), because its children would inherit it for the whole unattended night: `unset PERF_IDLE_MIN_SECS` first. Measurements taken with the owner at the PC carry more noise from their input and background load, so read the floor and `minDetectableMs` before believing a verdict, and do not use such a run to build an A/A floor that a night will rely on. `perf-ablate --attended` is the same idea for that tool alone (the minimum becomes 0 and `attended: true` is recorded).

## 4. Morning

`npx tsx tools/perf-lab.ts report --night <date>`, where `<date>` is the date the night STARTED, writes `/home/danie/perf-lab/nights/<date>.md` and one self-contained `.html`. The closing block of the session carries one orange line per pending card, copied from the md's `Choices: Accept | Reject` lines. Cards under "Re-queued" need no decision and get no line. On every other card, Accept means take the action the list below gives for its verdict (a draft PR, a proposal card, or shelving), and Reject means decline it; record either with `ledger decide` and the owner's reason.

Read the verdicts the way the report states them. A card whose run was interrupted is never acted on, whatever its verdict: a run with one interrupted scenario and one scenario that is `improved`, `regressed` or `pixels-changed` reports that verdict.
- `improved` and pixels identical within the A/A floor: open the candidate as a draft PR for the owner.
- `pixels-changed`: a tradeoff. It becomes a proposal card, never a PR.
- `neutral`: nothing at or above `minDetectableMs` was seen. Smaller effects are not ruled out. Shelve it with that size.
- `undecided (...)`: the run stopped before its last look (budget or interruption). No conclusion either way. A budget stop is shelved unless the owner asks for a longer run.
- `regressed`: shelve it with its numbers and the reason.
- `screened-out`: in the screen, the upper bound of the targeted cost's 95% CI was below `--min-target-ms`. Shelve it with the screen numbers.
- `not-comparable` or `undecidable` (in any scenario): the runner leaves the entry `queued`; never shelve the idea for it. Read `reason`: a floor reason (missing, stale, origin changed, no pixel floor) needs `perf-ab --aa`; population drift between arms or a session with no data needs only a rerun. `undecidable` has a timing result but no usable pixel verdict.
- `error`, or any interrupted run: the entry stays `queued` for the next night, and two such runs in a row stop the night. Usually the stack failed, but a candidate-specific failure (an unresolvable `--base` or `--cand`, a refused pin) repeats every night: if the same entry fails twice, set it back to `idea` and fix it.

Record each owner answer with `ledger decide <id> accepted|rejected|shelved --reason "<text>"` and commit the ledger entry, so the next session does not retry a decided idea.

## 5. Three.js per-draw counters (a measurement build, never shipped)

A profile says a share of `renderer.render` is three's per-draw path (`setProgram`, `WebGLUniforms.upload`, `renderBufferDirect`); it does not say which branches of that path the scene actually takes. `tools/three-overhead-census.ts` answers that with counts, from a build made with `ACJS_THREE_COUNTERS=1`: `tools/lib/three-counters.ts` injects counters into `node_modules/three/build/three.module.js` at build time (the Vite plugin is absent without the variable, so the default build is byte-for-byte unchanged: `bash tools/three-counters-build-proof.sh` builds both and compares hashes). The page then has `window.__threeCounters`, a ring of the last 120 frames.

- Run: serve the counter build (`node --import tsx tools/serve-build.ts <dist dir> <port>`), attach as for `perf-ablate`, then `npx tsx tools/three-overhead-census.ts --scenario town-40fps [--param objbatch=0] [--label L]`. It writes `~/perf-lab/probes/three-census-<utc>.json` (summary and the raw frames). Any other build refuses with exit 3.
- The counters are counts, not costs (section 1): the hooks add work, so a counter build's frame times mean nothing. Use them to say which branch a scene pays for (a material whose `version` moves every draw, light uniforms re-uploaded after every program switch), then measure that branch's cost with a profile or an ablation before acting on it.
- A three upgrade that moves an injected anchor makes the build fail naming the anchor (`EDITS` in `tools/lib/three-counters.ts`); update the anchors, never skip one.

## 6. Running on the alt PC (`PERF_HOST=alt`)

The lab was written for the owner's main PC. The alt PC is a second Windows machine where the lab runs as a STANDARD (non-admin) user in Windows session 0 over SSH, with WSL beside it. There the main PC's readings do not work: `Get-CimInstance` (any class), `tasklist.exe` and `Get-NetTCPConnection` are denied, `GetLastInputInfo` reports session 0's own idle time (never the console user's), and the console-session query throws. `PERF_HOST=alt` swaps those readings for ones that do work. The mode is selected by that variable only, never detected, and a value other than `alt`, `main` or unset is an error (`tools/lib/perf-host.ts`). Every live tool already calls `idleOverrideProblem()` at start, which now also rejects a bad `PERF_HOST` (and, in alt mode, a bad `PERF_GPU_BUSY_MAX_PCT`) before any lock or login.

**What the preflight checks in alt mode** (`tools/lib/perf-preflight.ts`; exit codes unchanged: 10 skip, 2 error; every unreadable or unparsable reading is an error, never a pass):

| Check | Main PC | Alt PC |
|---|---|---|
| Idle | `GetLastInputInfo` through powershell | `powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\altpc\probe.ps1` (the altpc probe), its `idle_input_s`: the CONSOLE user's keyboard and mouse idle time. A `null`, a missing key or unparsable output is an error (exit 2). Under the same 1200 s minimum and the same `PERF_IDLE_MIN_SECS` override |
| acclient.exe | `tasklist.exe` | skipped (denied) |
| Console session | session-id query | skipped (it throws; the probe reads the console user itself) |
| Listening ports | `ss -ltn` plus `Get-NetTCPConnection` | `ss -ltn` plus `netstat.exe -ano` (LISTENING TCP rows) |
| GPU busy | none | `nvidia-smi.exe --query-gpu=utilization.gpu --format=csv,noheader,nounits`, readings 1 s apart until 3 IN A ROW are at or under 15% (the peak over the GPUs is each reading); a game or a video uses the GPU with no input at all, so anything else skips (exit 10). The lab's OWN page draws until it is closed (the world page measured 36-67% of this GPU, 0% two seconds after `page.close`), so the check between two sessions accepts busy readings only BEFORE the first quiet one (the closing tail); a busy reading after a quiet one is a load that came back and refuses. At most 8 readings, none started that could not finish inside the check's limit (the overall cap less 5 s), and every path with no quiet window ends with a refusal reason, never the cap's error. `PERF_GPU_BUSY_MAX_PCT=<0..100>` moves the threshold. A missing or unreadable `nvidia-smi.exe` is an error in alt mode. Each call has its OWN 15 s limit (a cold `nvidia-smi.exe` through WSL interop in session 0 may take several seconds; the generic 20 s check limit would be shared by all three calls), and a call that outlives it is an error (exit 2), never a pass |
| CPU | `Get-CimInstance` (a fact) | the probe's `cpu_pct_30s` (a fact), plus `free_ram_gb` |
| Bridge sessions | bridge `health` | unchanged |

The recorded facts gain `host`, `gpuBusyPct` and `freeRamGb` in alt mode only; the main PC's facts keep exactly their old keys.

**The floor key's GPU.** A floor key holds the real GPU names and driver versions so a driver update gets fresh floors. It used to come only from `Get-CimInstance Win32_VideoController`; where CIM is denied the query printed nothing and the key silently became `unknown-gpu` with no drivers. `machineInfo` (`tools/perf-ab.ts`, `tools/lib/machine-gpu.ts`) now tries, in order: CIM (first, so the main PC's key is exactly what it was and its floors on disk keep matching), the attached browser's CDP `SystemInfo.getInfo` (`gpu.devices`: the adapters and driver versions Edge itself sees; needs `--attach` or `AC_ATTACH`), then `nvidia-smi.exe` (the cdp and nvidia-smi readings are accepted only with a driver version for every GPU they name, else the next source is tried: a key without a driver would not change on a driver update; its driver number, 610.88, is not the Windows driver version, 32.0.16.1088, so a run that falls back to it gets a different key than a CDP run of the same machine: a floor rebuild, never a wrong comparison). With no source, or only a software rasteriser (SwiftShader, llvmpipe), `perf-ab` exits 2 saying what each source answered, and writes no floor. The browser version is held to the same rule: when neither CIM nor the attached browser (`--attach` / `AC_ATTACH`, `/json/version`) gives one, `perf-ab` exits 2 instead of keying on `unknown-edge` (which would not change on a browser update). On the alt PC, where CIM is denied, that means attaching the lab's Edge. The log line names the source: `GPU from cim|cdp|nvidia-smi`. The host name is part of the key, so the alt PC's floors never mix with the main PC's.

**Crowd spawning on the alt PC.** `crowd-npcs` and any scenario with `population.spawn` stay local-only with no override (section 2): the bridge the page holds must be loopback. The ACE they reach, however, is on the main PC across the LAN, so the bridge's UPSTREAM is not loopback, and the owner approved (2026-12-07) exactly one allowance for that. In alt mode the gate (`tools/lib/crowd-upstream.ts`) additionally requires the bridge's upstream to be loopback or a private-LAN IPv4 literal named in `PERF_CROWD_ALLOW_UPSTREAM` (comma list, for example `PERF_CROWD_ALLOW_UPSTREAM=192.168.1.20`). Public addresses, private ones not listed, hostnames (never resolved), IPv6, a multi-server bridge and an upstream that cannot be determined all refuse with `CrowdTargetError` and nothing sent; an entry in the env that is not a private-LAN literal refuses the whole list. The page cannot say where its bridge forwards, so the gate reads it from the bridge PROCESS: `ss -ltnp` finds the listener on the bridge's port (it must be exactly ONE process, bound to loopback: two different pids on the port, a wildcard `0.0.0.0`/`*` bind or a row with no visible pid refuse), and its command line (only a `services/ws-tcp-bridge/.../bridge.ts|js` script counts; an empty positional argument keeps its slot, as the bridge itself reads it) and `BRIDGE_TARGET` give the target with the bridge's own precedence (argv[1], then `BRIDGE_TARGET`, then 127.0.0.1). So the bridge must run in the alt PC's WSL (`npx tsx services/ws-tcp-bridge/src/bridge.ts 9090 <ACE host> 9000`); a bridge running on the Windows side cannot be inspected and refuses. Each use logs `[crowd-upstream] LAN allowance used: bridge ws://127.0.0.1:9090 forwards to <ip> ...`. On the main PC (no `PERF_HOST`) nothing changed and the variable is ignored.

**The Edge launcher.** `tools/perf-edge.ts` is the launch command the night scripts carried (`/home/danie/perf-lab/queue-*`), in the repo and tested:

```
npx tsx tools/perf-edge.ts --machine alt --port 9345 --profile dw-perf     # prints PID=<Windows browser pid>; progress on stderr
npx tsx tools/perf-edge.ts stop --port 9345                                 # CDP Browser.close, then the verified browser pid if it is still up; refuses an Edge perf-edge did not start
```

Flags: headless=new, `--ignore-gpu-blocklist --use-angle=d3d11` (the real GPU), `--mute-audio`, `--remote-debugging-port`, a throwaway profile under the Windows `%TEMP%` (`--profile-root` when `cmd.exe` is unavailable), `--window-size=1280,800` and the pointer blink settings. `--machine` is required and picks only the wait (main 60 s, alt 180 s; `--wait-s` overrides), because a cold CDP start on the alt PC is slow. A port that already answers is exit 10: it never attaches to an Edge it did not start. Stop it with `stop`, never by killing the WSL launcher: killing the launcher leaves the Edge running (measured 2026-12-07). `start` writes a launch record (`~/perf-lab/edge/<port>.json`: browser pid, port, profile folder) and `stop [--profile <name>]` closes only an Edge it can prove it started: the record must exist for the port, the browser pid CDP reports must equal the record's, and the browser's own command line (CDP `SystemInfo.getInfo`; `Browser.getBrowserCommandLine` needs `--enable-automation`, which the lab's Edge does not carry) must carry `--remote-debugging-port=<port>` and `--user-data-dir=<the recorded profile>`. Anything else (two lab sessions on one port, an Edge the owner started there, no record) is exit 10 with nothing closed or killed. The force-kill fallback ends that one verified pid with `taskkill /F` and never `/T`. `--dry-run` prints the command.

**A run on the alt PC** (inside the alt PC's WSL, with the repo checked out and `npm ci` done):

```
export PERF_HOST=alt
# only for a crowd scenario: the main PC's ACE, and a bridge started by hand in this WSL pointing at it
# export PERF_CROWD_ALLOW_UPSTREAM=<main PC LAN address>; npx tsx services/ws-tcp-bridge/src/bridge.ts 9090 $PERF_CROWD_ALLOW_UPSTREAM 9000 &
npx tsx tools/perf-edge.ts --machine alt --port 9345 --profile dw-perf
AC_ATTACH=http://127.0.0.1:9345 AC_BASE=... AC_BRIDGE=ws://127.0.0.1:9090 AC_DW_FILES_DIR=... AC_DW_FILES_DIR_BROWSER='C:\...' \
  npx tsx tools/perf-ab.ts --aa --base <rev> --scenarios town-40fps       # floors first, as on the main PC
npx tsx tools/perf-edge.ts stop --port 9345
```

The lab's own rules apply unchanged (own worktree, a time budget, never `flock` around a perf tool, floors first). Floors are per machine: build them on the alt PC before comparing a candidate there, and never compare an alt-PC number with a main-PC one. What this section could not verify: the alt PC itself was not contacted when it was written, so the probe path, the `netstat.exe` and `nvidia-smi.exe` readings under the standard user, the Edge wait times and `Browser.close` there are taken from the spike's report until the first live run.

## 7. Alt PC: one-command run

Section 6 is how the lab behaves on the alt PC. This section is how to start it. One command on the main PC syncs the worktree to the alt PC, takes the perf lease, runs the whole flow there and pulls the results back:

```
npm run perf:alt -- --server-host <the machine running ACE> [options]
```

Set `PERF_ALT_SERVER_HOST` once (for example in the shell profile) and `--server-host` can be left off. No address is built into the repo: the host is the LAN name or address of the machine that runs ACE, as the alt PC sees it, and it becomes the bridge's upstream. Needs `altpc` on PATH (the wrapper refuses with exit 75 and starts nothing when it is not). Run it from the worktree root, in the background, with a time budget (the run lasts the perf-ab budget plus a few minutes).

**What it does.** `tools/perf-alt.ts` (the wrapper, `npm run perf:alt`) runs `altpc run --kind perf --budget <ceiling + 30m> --wait 5m --label <label> --own-procs msedge --env AC_PASSWORD=... --pull perf-out -- npx tsx tools/perf-lab-alt.ts <flags>`. `tools/perf-lab-alt.ts` then runs inside the alt PC's WSL, in order: a revision for the synced tree (no `.git` is synced, so a parentless commit with fixed dates gives the same sha for the same tree; a directory that already holds a real `.git` keeps its own HEAD and is never touched), the ws-tcp bridge to the ACE host in its own process group (it must be up BEFORE the preflight: a closed port hangs the bridge-health check), `tools/perf-preflight.ts`, headless Edge through `tools/perf-edge.ts`, `tools/perf-alt-prep.ts` (build of the sha, dat import on first entry, the character, and the way out of The Loom for a new character: the Figure of Light, then the object named DreamWeave), and `perf-ab --aa` (an A/A floor build; an A/B on the alt PC is refused for now, because the synced tree has no git history, so there is no second rev to compare: `--base` and `--cand` exit 64 with that reason). Cleanup runs however the run ends (an error ends on `RESULT: FAILED (exit 2)`, never OK), also on a signal (the Edge stop is then capped at 20 s so the bridge kill still fits in altpc's 30 s kill window; a bridge start refuses when something already listens on the bridge port): `perf-edge stop`, then a TERM and a KILL of the bridge's whole process group. Each step prints its exit code and time, and the last line is `[perf-lab-alt] RESULT: ...`.

**Exit codes.** `perf-ab`'s exit passes through the alt command, `altpc` and the wrapper unchanged:

| Exit | Meaning |
|---|---|
| 0 | a result was written |
| 3 | **floor not complete yet: NOT a failure.** The budget ran out before the pool was full, or the run was interrupted. The partial pool is saved: run the same command again (same `--label` and `--floors-dir`) and it extends the pool. The output says `RESULT: NOT COMPLETE (not a failure)`. An agent once spent an hour treating this as an error |
| 10 | the preflight skipped the run: the machine was busy, or the owner was active at the alt PC inside the idle window (1200 s by default). Nothing was measured. `--owner-present` turns the idle check off for the run |
| 2 | an error (the lines above the RESULT line say which step) |
| 64 | bad arguments (checked before anything is synced or started) |
| 75 | altpc could not run it (the lease is held, the alt PC is unreachable or busy), or `altpc` is not on PATH, or another tool holds the perf account |
| 78 | the account lacks the staff access level (a Developer-level account or higher is needed) |
| 124, 137 | a step hit its time ceiling and was killed |

**Flags** (the wrapper takes all of them; `npx tsx tools/perf-lab-alt.ts --help` lists the alt command's):

| Flag | Default | Meaning |
|---|---|---|
| `--server-host` | `PERF_ALT_SERVER_HOST`, else required | the machine running ACE |
| `--scenario` | `dungeon-1` | scenario name, or a comma list |
| `--label` | `alt-aa-<scenario>` (a comma list joins with `_`) | the run's directory name under `perf-out/runs` |
| `--pool` | 20 | A/A pool size, an integer of at least 20 (perf-ab refuses less) |
| `--budget-min` | 70 | perf-ab's budget in minutes |
| `--timeout-min` | budget + 10 | the hard ceiling for perf-ab; the altpc lease is this plus 30 minutes |
| `--floors-dir` | `floors` | a directory name under `perf-out/`; give a different one to keep a trial's floors apart from the real ones |
| `--idle-min` | the preflight default (1200 s) | `PERF_IDLE_MIN_SECS` for the run |
| `--owner-present` (wrapper only) | off | the owner is at the alt PC: `--idle-min 0` for this run. It changes nothing in altpc's configuration |
| `--wait` (wrapper only) | `5m` | how long altpc waits for the perf lease |
| `--account`, `--character`, `--town` | `perfbench`, `Perf Bench Alt`, `Shoushi` | the perf account, its character and the character's starting town. The defaults are neutral stand-ins: pass the real ones |
| `--server-port`, `--bridge-port`, `--edge-port`, `--edge-profile` | 9000, 9090, 9345, `dw-perf` | the ACE port, the bridge's local port, Edge's CDP port and profile name |
| `--dats-dir` | `/mnt/c/Turbine/Asheron's Call` | the alt PC's client dats as WSL sees them; a `/mnt/<drive>/...` path is also given to the browser as `<DRIVE>:\...` |
| `--prep-only` | off | stop after build, dat import and character |
| `--dry-run` | off | print the plan (alt command) or the `altpc` command line (wrapper) and exit 0 |

**Account and password.** Nothing private lives in this public repo: no account, address or password. The account and character come from `--account` and `--character` (the defaults are neutral stand-ins, so pass the lab's real ones). The password comes from the `AC_PASSWORD` environment variable and nowhere else: there is no default, and the account name is NOT used as a fallback. Without it a real run exits 64 before anything is synced or started (a `--dry-run` needs none and prints it as `<redacted>`). The wrapper reads `AC_PASSWORD` from the main PC's environment and gives it to altpc as one `--env AC_PASSWORD=...` pair (altpc does not forward the environment on its own), so set it on the command line, for example `AC_PASSWORD=... npm run perf:alt -- ...`, and never write it into a file. The account needs a Developer or higher access level (a database change the owner approves, never an ad-hoc write); without it the staff check exits 78.

**Where to point it.** `dungeon-1` (landblock 0x8602, a dungeon) is the alt PC's default scenario: it is away from the areas another perf session uses, so a run does not disturb them. Those areas are Holtburg (landblock 0xA9B4 in realm 0: `town-noon`, `town-40fps`, `a9b4-census`, `tent-a1a4`; and 0xA8B5, `holtburg-town-view`) and, in realm 1, landblocks 0x1FB5 and 0x02E7. They are NOT refused: the command runs any scenario you name, so the choice not to is yours. Crowd scenarios keep the rules of section 6 (local-only, with the LAN allowance named there).

**Things that look like failures and are not.** `altpc: CONTAMINATED (foreign process MsMpEng ...)` is altpc noting Windows Defender or the telemetry runner using CPU in session 0; it is reported, not a reason to throw the run away unless the numbers drift. A floor of 19 sessions after a budgeted run is exit 3: run again. `--own-procs msedge` is what tells altpc that the Edge this command starts is ours.

**Not verified by this section's tests.** The tests (`tests/verify-perf-lab-alt-command.ts`) pin the argument mapping, the exit-code reporting, the cleanup order, the synthetic sha (real git) and the process-group kill (real processes) with fake steps. The live flow itself was run by hand on the alt PC before this command existed (an exit-0 A/A floor and a short run); the command's own first live run is the check of the wiring.
