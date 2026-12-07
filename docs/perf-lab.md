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
