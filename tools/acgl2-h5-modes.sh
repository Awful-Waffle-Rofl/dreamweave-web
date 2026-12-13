#!/bin/bash
# acgl2-h5-modes.sh - H5 compositing experiment: the same perf-trace of the three.js and acgl2 arms of ONE scenario in several Edge launch modes, in one sim job.
# The lane's own Edge is headless=new on D3D11 and its traces show the viz thread in SoftwareRenderer::DoDrawQuad and a GLES2::ReadPixels on the main thread, so this
# starts its OWN Edge (tools/perf-edge.ts, with PERF_EDGE_HEADED / PERF_EDGE_EXTRA_ARGS) per mode and attaches perf-trace to it. NOT for crowd scenarios (no lock here).
#
#   sim submit --class batch --no-page --budget 45m --mem 5 --machine midrange1 --source commit:<sha> --repo dreamweave-web --pull runs-acgl2 --label h5-modes -- \
#     bash tools/acgl2-live-twin.sh bash tools/acgl2-h5-modes.sh eastham-square [mode ...]      (modes: base gpuflags headed; default: base gpuflags)
#
# Output: runs-acgl2/h5m-<mode>-<scenario>-<arm>-<n>/ as acgl2-h5-trace.sh writes it, and one MODE_EXIT line per mode. The headed mode opens a real window on the PC.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
[ $# -ge 1 ] || { echo "usage: acgl2-h5-modes.sh <scenario> [mode ...]"; exit 64; }
scn=$1; shift
modes=("$@"); [ ${#modes[@]} -gt 0 ] || modes=(base gpuflags)
# One fixed port per mode name, used for both the stale-Edge cleanup and the launch.
port_of() { case "$1" in base) echo 9462 ;; gpuflags) echo 9463 ;; headed) echo 9464 ;; esac; }
# Edges an earlier failed start may have left (cold starts on a standard-user PC take over a minute): stop them first; a refusal (not ours) is fine.
for old in base gpuflags headed; do npx tsx tools/perf-edge.ts stop --port "$(port_of "$old")" --profile "h5m-$old" >/dev/null 2>&1; done
for mode in "${modes[@]}"; do
  case "$mode" in
    base) export PERF_EDGE_HEADED=0 PERF_EDGE_EXTRA_ARGS="" ;;
    gpuflags) export PERF_EDGE_HEADED=0 PERF_EDGE_EXTRA_ARGS="--enable-gpu-rasterization --disable-software-rasterizer --enable-zero-copy" ;;
    headed) export PERF_EDGE_HEADED=1 PERF_EDGE_EXTRA_ARGS="" ;;
    *) echo "unknown mode $mode"; continue ;;
  esac
  port=$(port_of "$mode")
  npx tsx tools/perf-edge.ts --machine main --port "$port" --profile "h5m-$mode" --wait-s 240
  rc=$?
  if [ "$rc" != 0 ]; then echo "MODE_EXIT $mode=edge-start-$rc"; npx tsx tools/perf-edge.ts stop --port "$port" --profile "h5m-$mode"; continue; fi
  AC_ATTACH="http://127.0.0.1:$port" H5_ORDER="three acgl2" H5_LABEL_PREFIX="h5m-$mode-" bash tools/acgl2-h5-trace.sh "$scn"
  echo "MODE_EXIT $mode=$?"
  npx tsx tools/perf-edge.ts stop --port "$port" --profile "h5m-$mode"
done
