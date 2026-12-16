#!/bin/bash
# acgl2-milestone-run.sh - THE ONE COMMAND of the milestone A/B (docs/acgl2-milestone.md). From a checkout that has this tool, node_modules and the sim client:
#
#   bash tools/acgl2-milestone-run.sh --rev origin/acgl2 --ref-dir <dir of the stored fdf0e334 reference shots> --out <result dir>
#
# It stages the acgl2 tree plus the pinned three.js reference (fdf0e334) into a scratch commit (never pushed), submits two sim jobs, waits for them, pulls their results and builds:
#   <out>/gallery/index.html   every candidate shot beside its stored fdf0e334 reference, with a diff image and the share of pixels that differ (tools/acgl2-milestone-gallery.ts)
#   <out>/perf-table.md        the interleaved perf A/B on midrange1: median and p95 per-frame CPU and finished-frame time at the standard scenes, a flag where acgl2 is >10% worse
# Jobs: SHOTS (class batch, no page, the shots of tools/acgl2-milestone-shots.ts on the tip) and PERF (one class-batch job per scene on midrange1, --accounts 2, each a tools/acgl2-verify-ab.sh run).
# The reference shots are NOT retaken: fdf0e334 is fixed. `--take-ref` takes them (a third job) into --ref-dir when the directory has no manifest.json.
#
# (--account pins the SHOTS job only: pinning the reference job too would make the two wait for the same account.)
# Options: --rev <rev> (default origin/acgl2, fetched) | --ref-dir DIR | --out DIR | --what shots,perf (default both) | --take-ref | --account NAME (pin the shots job) | --reps N (perf reps, default 32)
#          --scenes a,b (perf scenes; default the standard five) | --dry-run (print the submit commands and stop)
# Exit 0 when every product was written; 3 a job failed or a product is missing; 2 usage. Never `--machine` except midrange1 for the perf job (owner-approved for perf only).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
REV="origin/acgl2"; REF_DIR=""; OUT=""; WHAT="shots,perf"; TAKE_REF=0; ACCOUNT=""; REPS=32; DRY=0
SCENES="eastham-square,eastham-square-night,holtburg-town-view,inn-a9b4,dungeon-1"
REF_REV="fdf0e334"
while [ $# -gt 0 ]; do
  case "$1" in
    --rev) REV="${2:-}"; shift 2 ;;
    --ref-dir) REF_DIR="${2:-}"; shift 2 ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --what) WHAT="${2:-}"; shift 2 ;;
    --take-ref) TAKE_REF=1; shift ;;
    --account) ACCOUNT="${2:-}"; shift 2 ;;
    --reps) REPS="${2:-}"; shift 2 ;;
    --scenes) SCENES="${2:-}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    *) echo "unknown argument: $1"; exit 2 ;;
  esac
done
[ -z "$OUT" ] && { echo "--out is required"; exit 2; }
[ -z "$REF_DIR" ] && { echo "--ref-dir is required"; exit 2; }
case "$WHAT" in *shots*|*perf*) ;; *) echo "--what is shots, perf or shots,perf"; exit 2 ;; esac
[ "$REV" = "origin/acgl2" ] && git fetch --quiet origin acgl2 < /dev/null
CAND=$(git rev-parse --verify "$REV^{commit}") || { echo "unknown revision $REV"; exit 2; }
PAR=$(git rev-parse --verify "$REF_REV^{commit}") || { echo "the reference revision $REF_REV is not in this clone"; exit 2; }
mkdir -p "$OUT" || exit 2
LOG="$OUT/run.log"
say() { echo "[milestone-run] $*" | tee -a "$LOG"; }

# 1. The scratch commit: the candidate tree plus the reference tarball (a synced tree has no .git, so the job cannot archive the reference itself on another PC).
TMP=$(mktemp -d "${TMPDIR:-/tmp}/acgl2-milestone-run.XXXXXX") || exit 2
trap 'rm -rf "$TMP"' EXIT
git archive --format=tar.gz -o "$TMP/ab-parent.tgz" "$PAR"
printf '%s\n' "$PAR" > "$TMP/ab-parent.sha"
export GIT_INDEX_FILE="$TMP/index"
git read-tree "$CAND"
for f in ab-parent.tgz ab-parent.sha; do
  H=$(git hash-object -w "$TMP/$f")
  git update-index --add --cacheinfo "100644,$H,$f"
done
TREE=$(git write-tree)
S=$(git -c user.name=milestone-scratch -c user.email=none commit-tree "$TREE" -p "$CAND" -m "scratch: staged reference $PAR for the milestone A/B of $CAND" < /dev/null)
unset GIT_INDEX_FILE
say "candidate $CAND, reference $PAR, scratch source $S"

submit() { # label, class args..., -- command
  sim submit "$@" < /dev/null
}
JOBS=()
SHOTS_JOB=""; PERF_JOB=""; REF_JOB=""
ACC=(); [ -n "$ACCOUNT" ] && ACC=(--account "$ACCOUNT")
if [[ "$WHAT" == *shots* ]]; then
  CMD="export ACGL2_MILESTONE_SHA=$CAND; timeout -k 30 5400 bash tools/acgl2-milestone.sh shots-cand; r=\$?; echo SHOTS_EXIT=\$r; exit \$r"
  if [ "$DRY" = 1 ]; then say "DRY: sim submit --class batch --no-page --mem 5 --budget 95m ${ACC[*]} --source commit:$S --repo dreamweave-web --label milestone-shots --pull runs-acgl2 -- bash -c '$CMD'"
  else SHOTS_JOB=$(submit --class batch --no-page --mem 5 --budget 95m "${ACC[@]}" --source "commit:$S" --repo dreamweave-web --label milestone-shots --pull runs-acgl2 -- bash -c "$CMD"); say "shots job $SHOTS_JOB"; fi
fi
PERF_JOBS=()   # "scene job" pairs: one job per scene, so a lost job (a supervisor dying on the perf machine) costs one scene and its verify-perf.json is still pulled for the others
if [[ "$WHAT" == *perf* ]]; then
  IFS=',' read -ra SC <<< "$SCENES"
  for s in "${SC[@]}"; do
    CMD="export ACGL2_MILESTONE_REPS=$REPS; timeout -k 30 2700 bash tools/acgl2-milestone.sh perf $s; r=\$?; echo PERF_EXIT=\$r; exit \$r"
    if [ "$DRY" = 1 ]; then say "DRY: sim submit --class batch --no-page --mem 5 --budget 50m --machine midrange1 --accounts 2 --source commit:$S --repo dreamweave-web --label milestone-perf-$s --pull runs-acgl2 -- bash -c '$CMD'"
    else J=$(submit --class batch --no-page --mem 5 --budget 50m --machine midrange1 --accounts 2 --source "commit:$S" --repo dreamweave-web --label "milestone-perf-$s" --pull runs-acgl2 -- bash -c "$CMD"); PERF_JOBS+=("$s $J"); say "perf job $s $J"; fi
  done
fi
if [ "$TAKE_REF" = 1 ] && [ ! -f "$REF_DIR/manifest.json" ]; then
  CMD="timeout -k 30 5400 bash tools/acgl2-milestone.sh shots-ref; r=\$?; echo REFSHOTS_EXIT=\$r; exit \$r"
  if [ "$DRY" = 1 ]; then say "DRY: sim submit --class batch --no-page --mem 5 --budget 95m --source commit:$S --repo dreamweave-web --label milestone-ref --pull runs-acgl2 -- bash -c '$CMD'"
  else REF_JOB=$(submit --class batch --no-page --mem 5 --budget 95m --source "commit:$S" --repo dreamweave-web --label milestone-ref --pull runs-acgl2 -- bash -c "$CMD"); say "reference job $REF_JOB"; fi
fi
[ "$DRY" = 1 ] && exit 0

# 2. Wait, then pull. `sim wait` exits with the job's code; a non-zero code of a shots job still leaves its manifest (a failed shot is a row, not a lost run).
BAD=0
artdir() { sim artifacts "$1" 2>/dev/null | awk '/runs-acgl2/ {print $1; exit}'; }
PJ=(); for pj in "${PERF_JOBS[@]}"; do PJ+=("${pj#* }"); done
# The shot jobs first: the gallery is pulled and built as soon as they finish, while the perf jobs (midrange1, slower to start) are still running.
for J in $REF_JOB $SHOTS_JOB; do
  sim wait "$J" < /dev/null >> "$LOG" 2>&1; rc=$?
  say "job $J exit $rc"
  [ "$rc" -ne 0 ] && BAD=1
done
if [ -n "$REF_JOB" ]; then
  A=$(artdir "$REF_JOB"); mkdir -p "$REF_DIR"; cp -r "$A"/milestone-ref/. "$REF_DIR"/ 2>/dev/null || { say "no reference shots in $A"; BAD=1; }
fi
if [ -n "$SHOTS_JOB" ]; then
  A=$(artdir "$SHOTS_JOB"); mkdir -p "$OUT/cand"; cp -r "$A"/milestone-cand/. "$OUT/cand"/ 2>/dev/null || { say "no candidate shots in $A"; BAD=1; }
  if [ -f "$OUT/cand/manifest.json" ] && [ -f "$REF_DIR/manifest.json" ]; then
    npx tsx tools/acgl2-milestone-gallery.ts --ref "$REF_DIR" --cand "$OUT/cand" --out "$OUT/gallery" --title "acgl2 ${CAND:0:8} vs fdf0e334" | tee -a "$LOG" || BAD=1
    say "gallery ready: $OUT/gallery/index.html (perf jobs still running)"
  else say "no gallery: need $REF_DIR/manifest.json and $OUT/cand/manifest.json"; BAD=1; fi
fi
for J in "${PJ[@]}"; do
  sim wait "$J" < /dev/null >> "$LOG" 2>&1; rc=$?
  say "job $J exit $rc"
  [ "$rc" -ne 0 ] && BAD=1
done
if [ ${#PERF_JOBS[@]} -gt 0 ]; then
  ARGS=()
  for pj in "${PERF_JOBS[@]}"; do
    s=${pj%% *}; J=${pj#* }; A=$(artdir "$J")
    mkdir -p "$OUT/perf/$s"
    if [ -n "$A" ] && cp "$A/milestone-perf-$s/verify-perf.json" "$OUT/perf/$s/" 2>/dev/null; then ARGS+=("$OUT/perf/$s"); else say "no verify-perf.json for $s (job $J)"; BAD=1; fi
  done
  [ ${#ARGS[@]} -gt 0 ] && { npx tsx tools/acgl2-milestone-perf.ts "${ARGS[@]}" --out "$OUT/perf-table.md" | tee -a "$LOG"; }
fi
say "done (BAD=$BAD): gallery $OUT/gallery/index.html, table $OUT/perf-table.md"
[ "$BAD" -eq 0 ] && exit 0 || exit 3
