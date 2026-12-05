# Perf lab: the Claude experiment loop

How a Claude session turns a measured cost into an overnight experiment the owner accepts or rejects in the morning. The tools are described in `perf-lab/README.md`; the statistics and owner decisions are in `docs/superpowers/specs/2026-12-03-perf-lab-plan.md`. This file is the procedure.

## 1. A hypothesis starts from a measured cost

Counts are not costs. A backlog entry (`perf-lab/backlog.json`) needs `evidence` that cites a cost (`backlog check` only checks that evidence is present; the session adding the entry, and its reviewer, check that it cites a cost): a `perf-ablate` row, a symbolicated profile, or a FramePhaseTimer phase, by its result path. A draw count, an object count or a census row is context, never evidence on its own.

Before adding an entry, run `npx tsx tools/perf-lab.ts ledger check <id|text>`. Exit 3 means the idea was already shelved or rejected; read the prior entry. Retry it only with a reason the earlier run did not have, recorded as `retryWhy`.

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
