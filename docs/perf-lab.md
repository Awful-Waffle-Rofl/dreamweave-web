# Perf lab: the Claude experiment loop

How a Claude session turns a measured cost into an overnight experiment the owner accepts or rejects in the morning. The tools are described in `perf-lab/README.md`; the statistics and owner decisions are in `docs/superpowers/specs/2026-12-03-perf-lab-plan.md`. This file is the procedure.

## 1. A hypothesis starts from a measured cost

Counts are not costs. A backlog entry (`perf-lab/backlog.json`) needs `evidence` that cites a cost (`backlog check` only checks that evidence is present; the session adding the entry, and its reviewer, check that it cites a cost): a `perf-ablate` row, a symbolicated profile, or a FramePhaseTimer phase, by its result path. A draw count, an object count or a census row is context, never evidence on its own.

Per-frame work (the `perf-ablate` primary metric, `frameStep` total) is main-thread CPU time. It cannot show a GPU-, present- or compositor-limited frame, so a frame-rate complaint is compared against effective fps and slow-frame % (`baseFrameRate` and each row's `frameRate` in `ablate.json`), never against work alone. Example: Eastham High on an RX 570 (job 20261211060959-0a5262) read 15.4 ms of work while the same run's frame intervals gave 36.0 fps with 66.9% of frames spanning 2 or more refreshes (the tool's numbers: medians over the base slices of each slice's fps and slow%; pooling every base frame gives 35.7 fps and 67.7%).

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

`npx tsx tools/perf-lab.ts report --night <date>`, where `<date>` is the date the night STARTED, writes `~/perf-lab/nights/<date>.md` and one self-contained `.html`. The closing block of the session carries one orange line per pending card, copied from the md's `Choices: Accept | Reject` lines. Cards under "Re-queued" need no decision and get no line. On every other card, Accept means take the action the list below gives for its verdict (a draft PR, a proposal card, or shelving), and Reject means decline it; record either with `ledger decide` and the owner's reason.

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

**The Edge launcher.** `tools/perf-edge.ts` is the launch command the night scripts carried (`~/perf-lab/queue-*`), in the repo and tested:

```
npx tsx tools/perf-edge.ts --machine alt --port 9345 --profile dw-perf     # prints PID=<Windows browser pid>; progress on stderr
npx tsx tools/perf-edge.ts stop --port 9345                                 # CDP Browser.close, then the verified browser pid if it is still up; refuses an Edge perf-edge did not start
```

Flags: headless=new, `--ignore-gpu-blocklist --use-angle=d3d11` (the real GPU), `--mute-audio`, `--remote-debugging-port`, a throwaway profile under the Windows `%TEMP%` (`--profile-root` when `cmd.exe` is unavailable), `--window-size=1280,800` and the pointer blink settings. `--machine` is required and picks only the wait (main 60 s, alt 180 s; `--wait-s` overrides), because a cold CDP start on the alt PC is slow. A port that already answers is exit 10: it never attaches to an Edge it did not start. Stop it with `stop`, never by killing the WSL launcher: killing the launcher leaves the Edge running (measured 2026-12-07). `start` writes a launch record (`~/perf-lab/edge/<port>.json`: browser pid, port, profile folder) and `stop [--profile <name>]` closes only an Edge it can prove it started: the record must exist for the port, the browser pid CDP reports must equal the record's, and the browser's own command line (CDP `SystemInfo.getInfo`; `Browser.getBrowserCommandLine` needs `--enable-automation`, which the lab's Edge does not carry) must carry `--remote-debugging-port=<port>` and `--user-data-dir=<the recorded profile>`. Anything else (two lab sessions on one port, an Edge the owner started there, no record) is exit 10 with nothing closed or killed. The force-kill fallback ends that one verified pid with `taskkill /F` and never `/T`. `--dry-run` prints the command.

**The Firefox launcher.** `tools/perf-firefox.ts` starts the headless lab Windows Firefox that the Firefox lane will drive over WebDriver BiDi (main PC only):

```
npx tsx tools/perf-firefox.ts start   [--port 9346] [--profile dw-perf-ff]   # prints PID=<Windows pid>; progress on stderr
npx tsx tools/perf-firefox.ts stop    [--port 9346] [--profile dw-perf-ff]   # BiDi browser.close, then taskkill /F of the verified recorded pid
npx tsx tools/perf-firefox.ts restart                                        # stop, then start (the recovery for a held BiDi session)
```

The launch line is the Step 0 spike's (`--headless --no-remote --new-instance --profile <dir> --remote-debugging-port <port> about:blank`) on a persistent profile folder `%USERPROFILE%\perf-lab-ff\<profile>`, whose `user.js` is rewritten on every start from `firefoxPrefs(downloadDirWin)` (exported from the tool; other tools import it, never copy it). `start` writes `~/perf-lab/firefox/<port>.json` and exits 3 when the port does not answer in `--wait-s` (60) or the launched process dies first (a second Firefox on a locked profile exits silently). A port that already answers is exit 10, nothing started; if a bare BiDi `session.status` says `ready:false`, a detached session holds that Firefox (a dropped socket does not free it), and `restart` ends it. `stop` kills only a recorded pid whose `Win32_Process` CommandLine names this profile and port and whose parent is not itself a lab process (the lab command line shows on the main process and one child); otherwise exit 10 and nothing is closed. App-update prefs are not set: the pref names exist in Firefox 162 but their effect was not tested.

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

## 7. The reality ladder (`tools/perf-ladder.ts`)

The lab is a headless Edge with an emulated 1568x775 canvas, DPR 1 and no UI panels. A player's browser is a window at some size and device pixel ratio with panels open. On a fast GPU the lab can read 60 fps where the player sees 35, so the ladder moves ONE lab condition at a time toward the player and reports, at each rung, effective fps, slow-frame %, CPU work ms and GPU ms.

```
npx tsx tools/perf-ladder.ts --scenario <name> --target <W>x<H>@<dpr> [--panels F12,F8] [--arms headless,headed,headed-dsf] [--per-arm 3] [--slices 4] --runs-dir <d> --label <l>
```

`--target` is required (the real window is not known; nothing is assumed). Rungs are cumulative inside one browser launch and share its base slices: canvas, then canvas + DPR, then canvas + DPR + panels. A step's cost is the difference between neighbouring rungs. Each rung is a `perf-ablate` row with node-side hooks (`Ablation.node`) and an `equals` control: the drawing buffer must reach the target size times the pixel ratio the rung sets (and the panels window must be up for the panels rung) or the rung is refused, and a revert that leaves the window or pixel ratio changed refuses it too.

Launch arms need a browser restart each, requested through the sim manager's browser-control directory (`tools/lib/browser-ctl.ts`; `SIM_BROWSER_CTL`, `SIM_BROWSER_CAPS`): A headless at DPR 1, B headed at DPR 1, C headed at the target's device scale factor, in the balanced order A B C C B A A B C. Each launch is one session (its base slices' median); arms are compared across launches, in ms as well as fps because fps does not compare across refresh rates. Three launches per arm is the minimum for a confidence interval; `--per-arm 2` gives medians and spreads only and the report says so. The slow-frame threshold is 1.5 x the refresh interval read on a blank page before the world loads. A headed arm whose window is not visible is refused (`hidden window`).

Without `SIM_BROWSER_CTL` (an older manager, a hand run) only the browser the job was given exists: the arm it is runs once, and every other arm or repeat launch is refused with `no browser control (SIM_BROWSER_CTL unset)`. Nothing is skipped or downgraded: every refusal is in `ladder.json` and `ladder.md` with its reason, and the exit code is 3 when there is any. Output: `<runs-dir>/<label>/ladder.json`, `ladder.md`, and per launch `launch-<n>-<arm>/` (`records.json`, `ablate.json`).

Not verified live when this was written: the panels window selector (`[data-panels-window-frame]`, the same element `tools/probe-settings-persistence.ts` reads) as the "panels are open" control, and the headed arms (they need a manager with browser control).
