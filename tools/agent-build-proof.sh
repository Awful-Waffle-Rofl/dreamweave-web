#!/usr/bin/env bash
# Proves the DreamWeave PLAYER bundle carries no page agent API, and that ACJS_AGENT_TEST_BUILD=1 makes a test bundle that does.
#
#   bash tools/agent-build-proof.sh      (run from any checkout; runs npm ci when node_modules is missing)
#   PROOF_DIR unset: a fresh mktemp -d, removed on exit (KEEP_PROOF=1 keeps it). PROOF_DIR set: used as given, never deleted (it must be empty or absent).
#
# Two production builds of THIS worktree, each into its own folder under $PROOF_DIR, edition dreamweave:
#   player  no flags (what the deployed image builds)
#   test    VITE_ACJS_URL_OVERRIDES=1 ACJS_AGENT_TEST_BUILD=1 (never deployed; docs/agent-play.md)
# and three runs of tools/check-built-assets.mjs, which scans the BUILT assets/*.js (never the source, never .map):
#   player          must pass
#   test            must FAIL, naming __acAgent, dwAgentApi, norender, dwAgentTravel, dwDialogPolicy, dwAgentAutoplay and dwAgentRoute (it is not a player bundle)
#   test --expect-agent   must pass (the positive control: the markers really are in the test bundle)
# Exit 0 proven; 1 a check failed; 2 a build failed. Every build runs under timeout and at low priority.
set -u
BUDGET=${BUILD_BUDGET_SECS:-1200}
ROOT=$(cd "$(dirname "$0")/.." && pwd) || exit 2   # not git: a sim machine gets the tree without .git
cd "$ROOT" || exit 2
[ -d node_modules ] || timeout -k 30 600 npm ci --ignore-scripts --no-audit --no-fund > /dev/null 2>&1 || { echo "[proof] npm ci failed"; exit 2; }
if [ -z "${PROOF_DIR:-}" ]; then
  PROOF_DIR=$(mktemp -d "${TMPDIR:-/tmp}/agent-build-proof.XXXXXX") || exit 2
  [ "${KEEP_PROOF:-}" = 1 ] || trap 'rm -rf "$PROOF_DIR"' EXIT
else
  mkdir -p "$PROOF_DIR" && [ -z "$(ls -A "$PROOF_DIR")" ] || { echo "[proof] PROOF_DIR=$PROOF_DIR is not an empty directory; the script only deletes a dir it created"; exit 2; }
fi
echo "[proof] working dir $PROOF_DIR"

build() { # name [env assignments...]
  local name=$1; shift
  echo "[proof] building $name"
  env -u ACJS_AGENT_TEST_BUILD -u VITE_ACJS_URL_OVERRIDES NODE_OPTIONS=--max-old-space-size=3584 ACJS_BUILD_ID=agent-build-proof VITE_ACJS_EDITION=dreamweave "$@" \
    timeout -k 30 "$BUDGET" nice -n 19 npx vite build --outDir "$PROOF_DIR/$name" --emptyOutDir > "$PROOF_DIR/$name.log" 2>&1
  local rc=$?
  if [ $rc -ne 0 ] || [ ! -f "$PROOF_DIR/$name/index.html" ]; then echo "[proof] $name build FAILED (exit $rc), see $PROOF_DIR/$name.log"; tail -15 "$PROOF_DIR/$name.log"; exit 2; fi
}
check() { # label expected-exit [args...]; runs check-built-assets on the named dir, output kept in $PROOF_DIR/<label>.check
  local label=$1 want=$2 dir=$3; shift 3
  node tools/check-built-assets.mjs "$PROOF_DIR/$dir" --root "$ROOT" "$@" > "$PROOF_DIR/$label.check" 2>&1
  local rc=$?
  if [ "$rc" -eq "$want" ]; then echo "[proof] OK   $label: check-built-assets exit $rc (wanted $want)"; else echo "[proof] FAIL $label: check-built-assets exit $rc, wanted $want"; cat "$PROOF_DIR/$label.check"; fail=1; fi
}

build player
build test VITE_ACJS_URL_OVERRIDES=1 ACJS_AGENT_TEST_BUILD=1

fail=0
echo "[proof] stamps: player $(grep -o 'acjs-agent" content="[a-z]*' "$PROOF_DIR/player/index.html"), test $(grep -o 'acjs-agent" content="[a-z]*' "$PROOF_DIR/test/index.html")"
check player 0 player
check test-as-player 1 test
if grep -q "__acAgent" "$PROOF_DIR/test-as-player.check" && grep -q "dwAgentApi" "$PROOF_DIR/test-as-player.check" && grep -q "norender" "$PROOF_DIR/test-as-player.check" && grep -q "dwAgentTravel" "$PROOF_DIR/test-as-player.check" && grep -q "dwDialogPolicy" "$PROOF_DIR/test-as-player.check" && grep -q "dwAgentAutoplay" "$PROOF_DIR/test-as-player.check"; then echo "[proof] OK   the refusal names __acAgent, dwAgentApi, norender, dwAgentTravel, dwDialogPolicy and dwAgentAutoplay"; else echo "[proof] FAIL the refusal does not name all six markers"; cat "$PROOF_DIR/test-as-player.check"; fail=1; fi
check test-expect-agent 0 test --expect-agent
# Independent of the tool under proof: grep the built JS directly. `norender` is the no-draw URL param (dreamweave/perf/noRender.ts): a player
# bundle that carries its name reads it, i.e. ?norender=1 could stop a player's draw loop; the test bundle must carry it (positive control).
nr_player=$(grep -l "norender" "$PROOF_DIR"/player/assets/*.js 2>/dev/null | wc -l)
nr_test=$(grep -l "norender" "$PROOF_DIR"/test/assets/*.js 2>/dev/null | wc -l)
if [ "$nr_player" -eq 0 ] && [ "$nr_test" -ge 1 ]; then echo "[proof] OK   norender is in $nr_test test-build chunk(s) and in none of the player build (a player page ignores ?norender=1)"; else echo "[proof] FAIL norender chunks: player $nr_player, test $nr_test"; fail=1; fi
# `dwAgentTravel` is the route follower's agent-only surface (`window.__acAgent.travel`, dreamweave/autoplay/agentTravel.ts): the follower has no player entry point.
tr_player=$(grep -l "dwAgentTravel" "$PROOF_DIR"/player/assets/*.js 2>/dev/null | wc -l)
tr_test=$(grep -l "dwAgentTravel" "$PROOF_DIR"/test/assets/*.js 2>/dev/null | wc -l)
if [ "$tr_player" -eq 0 ] && [ "$tr_test" -ge 1 ]; then echo "[proof] OK   dwAgentTravel is in $tr_test test-build chunk(s) and in none of the player build (no route follower in a player page)"; else echo "[proof] FAIL dwAgentTravel chunks: player $tr_player, test $tr_test"; fail=1; fi
# `dwDialogPolicy` is the strict playtest's dialog policy (`__acAgent.dwDialogPolicy`, dreamweave/dialogPolicy.ts): it answers game popups by itself, test build only.
dp_player=$(grep -l "dwDialogPolicy" "$PROOF_DIR"/player/assets/*.js 2>/dev/null | wc -l)
dp_test=$(grep -l "dwDialogPolicy" "$PROOF_DIR"/test/assets/*.js 2>/dev/null | wc -l)
if [ "$dp_player" -eq 0 ] && [ "$dp_test" -ge 1 ]; then echo "[proof] OK   dwDialogPolicy is in $dp_test test-build chunk(s) and in none of the player build (no dialog policy in a player page)"; else echo "[proof] FAIL dwDialogPolicy chunks: player $dp_player, test $dp_test"; fail=1; fi
# `dwAgentAutoplay` is Auto Fight's agent-only bridge (`window.__acAgent.autoplay`, dreamweave/autoplay/agentAutoplay.ts): Auto Fight has no agent entry in a player page.
ap_player=$(grep -l "dwAgentAutoplay" "$PROOF_DIR"/player/assets/*.js 2>/dev/null | wc -l)
ap_test=$(grep -l "dwAgentAutoplay" "$PROOF_DIR"/test/assets/*.js 2>/dev/null | wc -l)
if [ "$ap_player" -eq 0 ] && [ "$ap_test" -ge 1 ]; then echo "[proof] OK   dwAgentAutoplay is in $ap_test test-build chunk(s) and in none of the player build (no agent Auto Fight bridge in a player page)"; else echo "[proof] FAIL dwAgentAutoplay chunks: player $ap_player, test $ap_test"; fail=1; fi
n_player=$(grep -l "__acAgent" "$PROOF_DIR"/player/assets/*.js 2>/dev/null | wc -l)
n_test=$(grep -l "__acAgent" "$PROOF_DIR"/test/assets/*.js 2>/dev/null | wc -l)
if [ "$n_player" -eq 0 ] && [ "$n_test" -ge 1 ]; then echo "[proof] OK   __acAgent is in $n_test test-build chunk(s) and in none of the player build"; else echo "[proof] FAIL __acAgent chunks: player $n_player, test $n_test"; fail=1; fi
exit $fail
