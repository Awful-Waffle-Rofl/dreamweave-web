# Perf lab: the Claude experiment loop

How a Claude session turns a measured cost into an overnight experiment the owner accepts or rejects in the morning. The tools are described in `perf-lab/README.md`; the statistics and owner decisions are in `docs/superpowers/specs/2026-12-03-perf-lab-plan.md`. This file is the procedure.

## 1. A hypothesis starts from a measured cost

Counts are not costs. A backlog entry (`perf-lab/backlog.json`) needs `evidence` that cites a cost: a `perf-ablate` row, a symbolicated profile, or a FramePhaseTimer phase, by its result path. A draw count, an object count or a census row is context, never evidence on its own.

Before adding an entry, run `npx tsx tools/perf-lab.ts ledger check <id|text>`. Exit 3 means the idea was already shelved or rejected; read the prior entry. Retry it only with a reason the earlier run did not have, recorded as `retryWhy`.

## 2. Build the candidate

One engineer per hypothesis, in its own worktree, on branch `perf/<id>` from `origin/main`. Before the candidate is queued:
- `npx tsc -p tsconfig.json --noEmit`, the vitest files the change touches, and `draw-census --check` all pass;
- `code-reviewer` has reviewed the diff;
- the entry gets `status: queued`, `branch` and `base` (the `origin/main` sha it was built from).

A `fidelity: tradeoff` entry (anything that changes what the player sees beyond the pixel floor) is measured like any other, but never becomes a PR from the loop: it becomes a proposal card for the owner.

## 3. Night

`npx tsx tools/perf-lab.ts night --dry-run` first, then `night` as a background call. It runs one candidate at a time through `perf-ab`, never starts one whose 35 minute budget overruns `--until`, and waits and retries when preflight skips (the owner is at the PC, a game session is open, or acclient.exe is running). Never wrap it in `flock` and never run another live tool beside it.

## 4. Morning

`npx tsx tools/perf-lab.ts report --night <date>` writes `/home/danie/perf-lab/nights/<date>.md` and one self-contained `.html`. The closing block of the session carries one orange line per pending card, copied from the md's `Choices: Accept | Reject` lines.

Read the verdicts the way the report states them:
- `improved` and pixels identical within the A/A floor: open the candidate as a draft PR for the owner.
- `neutral` or `undecided`: no effect at or above `minDetectableMs`. It is not "no effect".
- `regressed` or `not-comparable`: shelve it with its numbers and the reason.
- `error`, or any run marked interrupted: the harness failed, not the idea. The entry stays `queued` for the next night, and two such runs in a row stop the night. Fix the stack before the next night.

Record each owner answer with `ledger decide <id> accepted|rejected|shelved --reason "<text>"` and commit the ledger entry, so the next session does not retry a decided idea.
