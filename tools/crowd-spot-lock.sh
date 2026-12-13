#!/bin/bash
# crowd-spot-lock.sh - run a command at the first FREE crowd spot, holding that spot's lock for the command's whole run.
#
#   bash tools/crowd-spot-lock.sh [--spots N] [--wait SECONDS] -- <command and args...>
#
# The Marae plateau crowd (crowd-ml-*) can run at CROWD_SPOT=0..3 (tools/lib/crowd-spots.ts), so up to four crowd jobs run at once, each at its own spot. This helper
# takes the first spot whose lock file is free (flock -n), exports CROWD_SPOT=<n> for the command, and replaces every argument that is exactly `{spot}` with <n>, because
# `sim run` starts the command on ANOTHER machine, where an exported variable does not arrive: put the number in the command itself, for example
#
#   bash tools/crowd-spot-lock.sh -- timeout -k 30 <max-wait+budget+2m> sim run --class batch --max-wait 40m --budget 30m --mem 5 \
#     --source worktree:<abs path> --repo dreamweave-web --label crowd-ab -- env CROWD_SPOT={spot} bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-ab-uncapped.ts --scenario crowd-ml-n40-day ...
#
# The lock files are $CROWD_SPOT_LOCK_DIR/crowd-spot-<n>.lock (default: ${TMPDIR:-/tmp}/crowd-spot-locks; every agent must use the SAME directory, so set it in the
# environment you launch from). With no free spot it waits, polling every 5 s, up to --wait seconds (default 3600), then exits 75. It prints `[crowd-spot-lock] spot <n>`
# on stderr before it starts. The command's exit code is the helper's; exit 2 is a usage error. --spots defaults to the number of spots the tool knows (4).
# A job that runs concurrently with a crowd job that does NOT use this helper (the old single-spot flock) shares spot 0: take spot 0 out of rotation with --first 1 while
# any such job is live. The lock is released when the command ends, however it ends (the file descriptor closes with the process).
set -uo pipefail
SPOTS=4
FIRST=0
WAIT=3600
while [ $# -gt 0 ]; do
  case "$1" in
    --spots) SPOTS="${2:-}"; shift 2 ;;
    --first) FIRST="${2:-}"; shift 2 ;;
    --wait) WAIT="${2:-}"; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
[[ "$SPOTS" =~ ^[1-9][0-9]*$ && "$FIRST" =~ ^[0-9]+$ && "$WAIT" =~ ^[0-9]+$ ]] || { echo "crowd-spot-lock: --spots, --first and --wait take whole numbers" >&2; exit 2; }
[ "$FIRST" -lt "$SPOTS" ] || { echo "crowd-spot-lock: --first must be below --spots" >&2; exit 2; }
[ $# -gt 0 ] || { echo "usage: crowd-spot-lock.sh [--spots N] [--first N] [--wait SECONDS] -- <command...>" >&2; exit 2; }
DIR="${CROWD_SPOT_LOCK_DIR:-${TMPDIR:-/tmp}/crowd-spot-locks}"
mkdir -p "$DIR" || exit 2
DEADLINE=$((SECONDS + WAIT))
while :; do
  for ((n = FIRST; n < SPOTS; n++)); do
    exec {fd}>"$DIR/crowd-spot-$n.lock" || exit 2
    if flock -n "$fd"; then
      echo "[crowd-spot-lock] spot $n" >&2
      args=()
      for a in "$@"; do if [ "$a" = "{spot}" ]; then args+=("$n"); else args+=("$a"); fi; done
      CROWD_SPOT="$n" "${args[@]}"
      exit $?
    fi
    exec {fd}>&-
  done
  if [ "$SECONDS" -ge "$DEADLINE" ]; then echo "[crowd-spot-lock] no free spot within ${WAIT} s" >&2; exit 75; fi
  sleep 5
done
