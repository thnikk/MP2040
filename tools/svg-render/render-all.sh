#!/usr/bin/env bash
# Shortcut for render_boards.py: render every board in a configs folder.
#
#   ./render-all.sh [configs-dir] [out-dir]
#
# Environment: JOBS (default: nproc), SIZE (default 1600xauto), OPTS (extra
# flags for svg2render.py, e.g. OPTS="--ss 1 --shadow 0" for fast previews),
# SKIP (space separated board names to leave out, default none),
# BG (transparent or gradient, default transparent).
set -euo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
configs=${1:-$HOME/Development/Git/MP2040/configs}
out=${2:-$here/renders}

args=("$configs" -o "$out" --jobs "${JOBS:-$(nproc 2>/dev/null || echo 4)}")
[[ -n ${SIZE:-} ]] && args+=(--size "$SIZE")
[[ -n ${BG:-} ]] && args+=(--bg "$BG")
if [[ -n ${SKIP:-} ]]; then
    read -r -a skip_names <<< "$SKIP"
    args+=(--skip "${skip_names[@]}")
fi
# shellcheck disable=SC2206  # OPTS is deliberately word split
[[ -n ${OPTS:-} ]] && args+=(-- $OPTS)

exec "$here/render_boards.py" "${args[@]}"
