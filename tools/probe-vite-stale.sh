#!/bin/bash
# probe-vite-stale.sh - does the Vite dev server notice a file that is REPLACED (new inode, what `git checkout` does) outside its root?
#
# The dev server's root is packages/renderer; the acgl2, shared, world-geom, network and dat-parser sources are outside it. Vite watches such a file
# only by the inode it had when it was first transformed, so a checkout that replaces the file leaves the old transform served until the server restarts,
# while a file under the root (its directories are watched) is served fresh. The result is a MIXED module graph: new renderer glue over old core files.
# Real case (2026-12-21, grass placement): the owner's preview was moved from one commit to a later one under a running server, and the page ran the
# commit's renderer files over the older acgl2 files.
#
# What it does: copies this tree (without .git) to a scratch directory, runs `npm ci` there, starts Vite on it, and for each of three files fetches its
# module, changes it, waits, fetches again:
#   outside-replaced  a file under packages/acgl2 unlinked and created anew, as `git checkout` does   - the case that goes stale
#   outside-inplace   a second file under packages/acgl2 appended to in place (an editor's way)
#   inside-replaced   a file under packages/renderer unlinked and created anew                    - the control: always fresh
# PROBE_ARM=fixed (default) runs the tree as it is; PROBE_ARM=unfixed removes the workspace-watch plugin from the copy's vite.config.ts first (the dev server as it was before tools/lib/vite-workspace-watch.ts).
# Output: one `PROBE <name> fresh|STALE` line per case, then PROBE_EXIT=<0 when every case is fresh, else 1>. Exit 5: Vite did not come up. Exit 6: npm ci failed.
#
#   sim submit --class batch --no-page --budget 20m --source worktree:<abs path> --repo dreamweave-web --label vite-stale -- bash tools/probe-vite-stale.sh
set -uo pipefail
SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 2
WORK=$(mktemp -d "${TMPDIR:-/tmp}/probe-vite-stale.XXXXXX") || exit 2
T="$WORK/tree"
VP=""
cleanup() { [ -n "$VP" ] && kill "$VP" 2>/dev/null; return 0; }
trap cleanup EXIT
trap 'exit 143' INT TERM
mkdir -p "$T" || exit 2
(cd "$SRC" && tar --exclude=./.git --exclude=./node_modules --exclude='./runs*' --exclude=./dat -cf - .) | tar -xf - -C "$T" || exit 2
ARM="${PROBE_ARM:-fixed}"
if [ "$ARM" = unfixed ]; then grep -v 'workspaceSourceWatchPlugin' "$T/vite.config.ts" > "$T/vite.config.ts.new" && mv "$T/vite.config.ts.new" "$T/vite.config.ts"; fi
echo "PROBE arm=$ARM plugin-lines=$(grep -c workspaceSourceWatchPlugin "$T/vite.config.ts")"
if ! (cd "$T" && npm ci --no-audit --no-fund >"$WORK/npmci.log" 2>&1); then tail -n 20 "$WORK/npmci.log"; exit 6; fi
PORT=3341
while ss -ltn 2>/dev/null | grep -q ":$PORT "; do PORT=$((PORT + 1)); done
(cd "$T" && NODE_OPTIONS=--max-old-space-size=2048 VITE_ACJS_EDITION=dreamweave node node_modules/.bin/vite --port "$PORT" --strictPort --host 127.0.0.1 >"$WORK/vite.log" 2>&1) &
VP=$!
up=0
for _ in $(seq 1 60); do
  if curl -sf --max-time 5 "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then up=1; break; fi
  if ! kill -0 "$VP" 2>/dev/null; then break; fi
  sleep 2
done
if [ "$up" != 1 ]; then echo "vite did not come up on $PORT"; tail -n 20 "$WORK/vite.log"; exit 5; fi
OUT=packages/acgl2/src/grass/GrassField.ts
OUT2=packages/acgl2/src/grass/GrassPass.ts
INN=packages/renderer/src/dreamweave/acgl2/frameCount.ts
get() { curl -s --max-time 60 "http://127.0.0.1:$PORT/@fs$T/$1"; }
# git checkout unlinks the old file and creates a new one (a new inode); an editor that saves by rename swaps it over. Both are done: unlink first, as git does.
replace() { cp "$T/$1" "$T/$1.new" && echo "export const $2 = 1;" >> "$T/$1.new" && rm "$T/$1" && mv "$T/$1.new" "$T/$1"; }
inplace() { echo "export const $2 = 1;" >> "$T/$1"; }
rc=0
check() { # name file mark: fresh as soon as the mark is served, STALE when 15 s pass without it
  for _ in $(seq 1 30); do
    sleep 0.5
    if get "$2" | grep -q "$3"; then echo "PROBE $1 fresh"; return 0; fi
  done
  echo "PROBE $1 STALE"; rc=1
}
# Prime: the server transforms (and starts watching) each file at its first request, as a page load does.
get "$OUT" >/dev/null; get "$OUT2" >/dev/null; get "$INN" >/dev/null
for f in "$OUT" "$OUT2" "$INN"; do
  if ! get "$f" | grep -q 'export'; then echo "PROBE prime-failed $f: the server did not serve it as a module"; get "$f" | head -c 300; exit 2; fi
done
if get "$OUT" | grep -q PROBE_MARK_; then echo "PROBE control: the mark is served before it exists"; exit 2; fi
replace "$OUT" PROBE_MARK_OUT_REPLACED; check outside-replaced "$OUT" PROBE_MARK_OUT_REPLACED
inplace "$OUT2" PROBE_MARK_OUT_INPLACE; check outside-inplace "$OUT2" PROBE_MARK_OUT_INPLACE
replace "$INN" PROBE_MARK_IN_REPLACED; check inside-replaced "$INN" PROBE_MARK_IN_REPLACED
echo "PROBE_EXIT=$rc"
exit "$rc"
