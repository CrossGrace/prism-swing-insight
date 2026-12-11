#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
: "${PRISM_STORAGE_ROOT:?Set an absolute PRISM_STORAGE_ROOT}"
[[ $PRISM_STORAGE_ROOT = /* ]] || exit 2
case "${1:-}" in
  primary) options=() ;;
  late) options=(--allow-late) ;;
  *) echo 'Expected primary or late' >&2; exit 2 ;;
esac
umask 077
mkdir -p "$PRISM_STORAGE_ROOT"
exec 9>"$PRISM_STORAGE_ROOT/market-collection.lock"
flock -n 9 || { echo 'Market collection already running' >&2; exit 1; }
calendar=$(mktemp)
trap 'rm -f "$calendar"' EXIT
"${PRISM_PYTHON:-python3}" tools/market_intelligence_calendar.py > "$calendar"
if [[ $(cat "$calendar") == '[]' ]]; then echo 'KRX closed'; exit 0; fi
status=0
run() {
  if [[ ${PRISM_SCHEDULE_DRY_RUN:-0} == 1 ]]; then
    printf '%s ' "$@"; printf '\n'
  else
    "$@" || status=1
  fi
}
run node tools/collect_market_intelligence_macro.mjs "$calendar" "${options[@]}"
run node tools/collect_market_intelligence.mjs "${options[@]}"
run node tools/collect_market_intelligence_closes.mjs
exit "$status"
