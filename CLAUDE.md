# CLAUDE.md - DreamWeave Web

DreamWeave Web is the DreamWeave fork of webAC: a browser client for the DreamWeave Asheron's Call server
(ACE). Upstream is https://github.com/jakemmarsh/webac; our changes live under `packages/renderer/src/dreamweave/`,
`deploy/web/env/dreamweave*.json`, `deploy/web/site-dreamweave/` and `services/ws-tcp-bridge` (the relay).
Read `NOTICE.md` for what this fork is and is not.

## Hard rules

- `gh` defaults to the UPSTREAM repo here. Every `gh pr create` / `gh pr view` / `gh pr merge` must pass
  `--repo Awful-Waffle-Rofl/dreamweave-web` (and `--base main` on create), or it targets jakemmarsh/webac.
- DreamWeave never hosts, streams or bundles the game's dat files, and never uses webAC's dat CDN. Players
  either download the community archive from mega.nz in their own browser after consenting, or pick their
  own files. No game-data request of any kind before that consent.
- No automation in the DreamWeave edition (no agent/MCP, routines, plugins, pairing). One edition switch
  (`isDreamWeave()` in `packages/renderer/src/dreamweave/edition.ts`) governs every entry point, through the
  guards in `packages/renderer/src/dreamweave/automationEntry.ts`; the relay refuses to start with any
  automation variable set to a non-empty value.
- Keep upstream files' diffs minimal: put DreamWeave code under `dreamweave/` and call it from guarded hook
  points (`isDreamWeave()`), so upstream merges stay easy.
- ASCII hyphens only in code, docs, commits and player-facing text.

## Tests

- A full `npm test` on a CLEAN `origin/main` already fails about 51 files, because upstream's reference
  fixtures are not in the public tree. Never read a red full run as your regression: build a baseline in a
  THROWAWAY worktree at the same base, run it, and compare the failing-file SETS (not the counts - the JSON
  reporter's suite count differs from the console's file count).
- Never `git stash` to get a baseline: the stash stack is shared across worktrees and other sessions.
- A machine-wide lock serialises full runs (`tests/_harness/suite-guard.ts`). `ACJS_TEST_LOCK=0` skips it;
  use that only for targeted single files, never for full runs on a shared machine.
- `tests/verify-test-suite-hygiene.ts` forbids tests that read `packages/**` source text. Source-pin tests
  are not available here: to make wiring in `main.ts` testable, extract the logic into a function and call it.
- `tests/verify-no-random-in-gameplay.ts` scans source text, so even a COMMENT naming a forbidden API trips it.
- `tests/verify-bridge-egress.ts` "late reply to an earlier socket" is timing-sensitive under load; rerun it
  alone before treating it as a regression.
- A new worktree has no `node_modules`: run `npm ci` in it first.

## Shell

- `pkill -f <pattern>` from an agent's Bash tool can match and kill its own shell. Kill by PID.
- Mutation-test with a script that asserts the target text is present before replacing it: a `sed` pattern
  that silently matches nothing produces a false "still green".

## Deploy

Deploying is owner-only. The compose services (`dw-relay`, `dw-web`), Caddy vhosts and the ACE side
(`Server.Network.TrustedProxyAddresses`) are documented in the ACE repo at `deploy/webclient/README.md`.
