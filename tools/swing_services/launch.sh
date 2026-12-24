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
# Include ignored files, keep raw names NUL-delimited and propagate either
# pipeline failure via pipefail. Reject executable, importable and configuration inputs.
extra=$(
    git ls-files --others -z | while IFS= read -r -d '' path; do
        [[ -f "$path" && ! -L "$path" && ! -x "$path" ]] || exit 6
        case "/${path,,}" in
            */node_modules/*|*/__pycache__/*|*/.env*) exit 6 ;;
            *.py|*.pyw|*.pyc|*.pyo|*.pyz|*.pth|*.so|*.so.*|*.pyd|*.dll|*.dylib|*.egg|*.whl|*.zip) exit 6 ;;
            *.js|*.mjs|*.cjs|*.jsx|*.ts|*.mts|*.cts|*.tsx|*.node|*.wasm|*.sh|*.bash|*.exe) exit 6 ;;
            *.env|*.json|*.jsonc|*.yaml|*.yml|*.toml|*.ini|*.cfg|*.conf|*.config|*/.npmrc|*/.node_repl_history) exit 6 ;;
            *) printf 1 ;;
        esac
    done
) || exit 6
if [[ -n "$extra" ]]; then
    export PRISM_SWING_UNTRACKED=1
fi
py="$HOME/.local/share/prism-swing/venv/bin/python"
[[ -x "$py" ]] || exit 6
if [[ "$job" == kis-compare ]]; then
    exec "$py" -B -m tools.kis_compare
fi
if [[ "$job" == r5 ]]; then
    exec "$py" -B -m tools.r5_session
fi
if [[ "$job" == kis-titles ]]; then
    exec "$py" -B -m tools.kis_titles daily
fi
if [[ "$job" == kis-research ]]; then
    exec "$py" -B -m tools.swing_research_bars
fi
exec "$py" -B -m tools.swing_session "$job"
