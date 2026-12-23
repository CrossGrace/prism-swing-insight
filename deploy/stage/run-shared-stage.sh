#!/bin/bash
# Stage: candidate code on the production data, read only. One script for every version.
# usage: run-shared-stage.sh <stage folder> [dashboard port] [archive port]
# The stage folder holds main (checkout), home, release and oci-stage-data.
# PRISM_CHART_ARCHIVE: folder of the production chart archive, as in the other units.
set -eu
umask 077
here=$(dirname "$(realpath "$0")")
d=$(realpath "$1"); port=${2:-8284}; mi=${3:-8294}; s=$HOME/.local/state; chart=${PRISM_CHART_ARCHIVE:?}
node="$HOME/.local/lib/node-v22.24.0/bin/node"
cd "$d/main"
# The production stores must be unwritable for this process tree (ReadOnlyPaths in the unit), or Stage does not start.
for x in "$s" "$s"/prism-{watchlist,watchlist/market,live-selection,live-oci,feed,agent-db1,agent-db1/archive,minute-archive,minute-archive-research,swing-alert,swing-research} \
  "$chart"; do
  if test -w "$x"; then echo "production data is writable: $x" >&2; exit 78; fi
done
test -z "$(ss -H -lnt "sport = :$port or sport = :$mi")"
exec 9>"$d/stage.lock"; flock -n 9
base="PATH=/usr/bin:/bin HOME=$d/home"
env -i $base PYTHONDONTWRITEBYTECODE=1 PRISM_DISABLE_SIGNAL_PUBLISH=1 python3 -B "$here/stage_sqlite.py" mi_service --root "$chart" serve --port "$mi" > "$d/archive.log" 2>&1 &
archive=$!; dashboard=
clean(){ if test -n "$dashboard"; then kill "$dashboard" 2>/dev/null || true; fi; kill "$archive" 2>/dev/null || true; wait 2>/dev/null || true; }
trap clean EXIT; trap 'exit 143' TERM INT
good=0
for _ in {1..30}; do kill -0 "$archive"; if ss -H -lnt "sport = :$mi" | grep -q "127.0.0.1:$mi"; then good=1; break; fi; sleep .2; done
test "$good" = 1
# No PRISM_EQUITY_PYTHON and no PRISM_PAPER_PYTHON: Stage can neither ask the broker nor change a paper policy or model.
env -i $base PRISM_SWING_CONTROL="$s/prism-live-selection" PRISM_PIPELINE_ROOT="$s" PRISM_KIS_TITLES_ROOT="$s/prism-kis-titles" \
  PRISM_WATCH_ROOT="$s/prism-watchlist" PRISM_SWING_HEALTH="$s/prism-swing-health" PRISM_OCI_BOARD_ROOT="$s/prism-agent-db1" \
  PRISM_OCI_R3="$s/prism-pointb-pattern-20261219/loops" PRISM_OCI_STUDY="$s/prism-agent-db1/pointb-20260911-1218" \
  PRISM_LIVE_OCI_ROOT="$s/prism-live-oci" PRISM_DISPLAY_FRED_ROOT="$s/prism-display-fred" PRISM_SWING_ALERT_ROOT="$s/prism-swing-alert" \
  PRISM_SWING_RESEARCH_ROOT="$s/prism-swing-research" PRISM_FEED_ROOT="$s/prism-feed" PRISM_STORAGE_ROOT="$d/oci-stage-data" \
  PRISM_LOCAL_RELEASE_HOME="$d/release" PRISM_LOCAL_HOST=127.0.0.1 PRISM_LOCAL_PORT="$port" PRISM_LOCAL_MI_ENABLED=0 PRISM_LOCAL_ATTEST=1 \
  PRISM_MI_PORT="$mi" PRISM_MI_LANE=archive NODE_OPTIONS="--max-old-space-size=384 --import=$here/stage-sqlite.mjs" \
  "$node" server/local-dashboard.mjs > "$d/dashboard.log" 2>&1 &
dashboard=$!
wait -n "$archive" "$dashboard"
