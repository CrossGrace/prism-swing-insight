#!/bin/bash
# The installed unit pins the verified deployment. A fetch never changes the running release.
set -euo pipefail
sha=$1
job=$2
[[ $sha =~ ^[a-f0-9]{40}$ && "$PWD" = "$HOME/prism-mi/release-${sha:0:8}" ]] || exit 6
head=$(git rev-parse HEAD) || exit 6
dirty=$(git status --porcelain --untracked-files=all --ignored=matching) || exit 6
[[ "$head" == "$sha" && -z "$dirty" ]] || exit 6
py="$HOME/.local/share/prism-swing/venv/bin/python"
[[ -x "$py" ]] || exit 6
exec "$py" -B -m tools.swing_session "$job"
