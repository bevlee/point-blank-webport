#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
root=$(realpath "${PB_GAME_ROOT:-$here/../../..}")
mode=${1:---build-only}
export PB_RENDER_COUNT=${PB_RENDER_COUNT:-16}
[[ $PB_RENDER_COUNT == 1 || $PB_RENDER_COUNT == 16 ]] || exit 2
export PB_HEIGHT=${PB_HEIGHT:-360}
case "$PB_HEIGHT" in 360|1080|1440) ;; *) exit 2;; esac
case "$mode" in --build-only|--production) ;; *) echo "Use --build-only or --production" >&2; exit 2;; esac
export PB_PLAYWRIGHT_MODULE="$here/node_modules/playwright/index.mjs"
export PB_CHROMIUM="${PB_CHROMIUM:-$HOME/.cache/ms-playwright/chromium-1260/chrome-linux64/chrome}"
PB_REVISION=$(git -C "$root" rev-parse HEAD)
export PB_REVISION
export PB_DATE=$(date -u +%F)
if ! git -C "$root" diff --quiet HEAD -- src server/src; then PB_REVISION+=-dirty; fi
work=$(mktemp -d "$root/.render-qa.XXXXXXXX")
trap 'if [[ -n ${monitor:-} ]]; then kill "$monitor" 2>/dev/null || true; fi; rm -rf -- "$work"' EXIT
cp "$here"/{*.mjs,client.ts,gpu.sh,summary.py} "$work/"
cd "$work"
for f in *.mjs; do node --check "$f"; done
node build.mjs
if [[ $mode == --build-only ]]; then echo "Build passed"; exit 0; fi
test -x "$PB_CHROMIUM" && test -f "$PB_PLAYWRIGHT_MODULE" || { echo "Missing Chromium or Playwright"; exit 1; }
out=$(mktemp -d "$here/run-$PB_DATE-XXXXXXXX")
echo "Results in $out"
: >cpu7.log
: >live7.log
bash gpu.sh >gpu.log & monitor=$!
trap 'kill "$monitor" 2>/dev/null || true; cp -p -t "$out" -- *.log *.json *.png 2>/dev/null || true; rm -rf -- "$work"' EXIT
timeout --kill-after=10s 325s node run.mjs 2>&1 | tee live7.log
curl --max-time 10 -fsS https://pb.bevsoft.com/health >after.json
python3 summary.py
