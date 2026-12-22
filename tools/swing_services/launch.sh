#!/bin/bash
# The installed unit pins the verified deployment. A fetch never changes the running release.
set -euo pipefail
sha=$1
job=$2
[[ $sha =~ ^[a-f0-9]{40}$ && "$PWD" = "$HOME/prism-mi/release-${sha:0:8}" ]] || exit 6
head=$(git rev-parse HEAD) || exit 6
[[ "$head" == "$sha" ]] || exit 6
git diff --quiet --ignore-submodules=none HEAD -- || exit 6
git diff --cached --quiet HEAD -- || exit 6
# Include ignored files too. Never import unsigned code or follow symlinks.
extra=$(git -c core.quotePath=false ls-files --others) || exit 6
if [[ -n "$extra" ]]; then
    while IFS= read -r path; do
        [[ -f "$path" && ! -L "$path" && ! -x "$path" ]] || exit 6
        case "${path,,}" in
            *.py|*.pyc|*.pyo|*.so|*.pth|*.sh|*.js|*.mjs|*.cjs|*.node|*.env|*/node_modules/*|node_modules/*) exit 6 ;;
        esac
    done <<< "$extra"
    export PRISM_SWING_UNTRACKED=1
fi
py="$HOME/.local/share/prism-swing/venv/bin/python"
[[ -x "$py" ]] || exit 6
if [[ "$job" == kis-titles ]]; then
    exec "$py" -B -m tools.kis_titles daily
fi
exec "$py" -B -m tools.swing_session "$job"
