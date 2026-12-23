"""Generate the next guarded Swing deployment wave without running scripts.

Existing waves are read only. See docs/SWING_OFFLINE_RELEASE_GUARD_ko.md.
"""
import argparse
import hashlib
import os
from pathlib import Path
import re
import shlex
import stat
import sys
import tempfile

from tools.swing_offline_guard import GuardError, REPO, SHA, git, require

MARKER = '# PRISM SWING OFFLINE GUARD v1'


def regular_text(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid(), 'WAVE_FILE')
    return path.read_text()


def replace_once(text, old, new):
    require(text.count(old) == 1, 'WAVE_LAYOUT')
    return text.replace(old, new, 1)


def atomic_replace(path, text):
    mode = stat.S_IMODE(path.lstat().st_mode)
    fd, temp = tempfile.mkstemp(prefix='.swing-guard-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def integrate(wave, from_wave, repo, migration, base=None):
    require(wave.is_absolute() and wave.resolve() == wave and wave.is_dir(), 'WAVE_PATH')
    match = re.fullmatch(r'wave([1-9][0-9]*)', wave.name)
    require(match and int(match.group(1)) == from_wave + 1 and from_wave > 0, 'WAVE_NUMBER')
    number = int(match.group(1))
    require((base or wave.parent / f'wave{from_wave}').is_dir(), 'BASE_WAVE_MISSING')
    for marker in ('base', 'stage-tested', 'configured', 'promoted', 'activated', 'local-post-ok'):
        require(not os.path.lexists(wave / marker), 'WAVE_ALREADY_USED')
    for directory in (repo, migration):
        require(directory.is_absolute() and directory.resolve() == directory and directory.is_dir(),
                'DEPENDENCY_PATH')
    require((migration / 'publish.py').is_file(), 'MIGRATION_PROVIDER')
    head = git(repo, 'rev-parse', 'HEAD')
    require(SHA.fullmatch(head) and not git(repo, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching'),
            'CANDIDATE_DIRTY')
    for name in ('swing_offline_guard.py', 'swing_book_guard.py'):
        require((repo / 'tools' / name).is_file(), 'GUARD_MISSING')
    files = ('env.sh', 'activate.sh', 'switch.sh', 'local-post.sh', 'books-check.py')
    texts = {name: regular_text(wave / name) for name in files}
    require(MARKER not in texts['env.sh'], 'WAVE_ALREADY_INTEGRATED')
    require(f'R="$first/wave{number}"' in texts['env.sh'], 'WAVE_ENV')
    for name in ('activate.sh', 'switch.sh', 'local-post.sh'):
        require(f'wave{number}/env.sh' in texts[name], 'WAVE_SOURCE')
    activation = 'test ! -e "$R/promoted"\n'
    require('"$runner" -B tools/swing_release_gate.py "$sha" --promote' in texts['activate.sh'],
            'WAVE_PROMOTION')
    texts['activate.sh'] = replace_once(texts['activate.sh'], activation, activation + 'offline_begin\n')
    switch = texts['switch.sh']
    require(switch.count('offline_live\n') >= 1, 'WAVE_SWITCH')
    switch = switch.replace('offline_live\n', 'offline_verify\noffline_live\n', 1)
    switch = replace_once(switch, ' prism-oci-practice ', ' prism-oci-live ')
    switch = replace_once(switch, 'echo "$sha" > "$R/activated"',
                          'offline_end\necho "$sha" > "$R/activated"')
    texts['switch.sh'] = switch
    texts['local-post.sh'] = replace_once(texts['local-post.sh'], 'echo "$sha" > "$R/local-post-ok"',
                                        'offline_end\necho "$sha" > "$R/local-post-ok"')
    env = f"""

{MARKER}
swing_guard_repo={shlex.quote(str(repo))}
swing_guard() {{
 (
  cd "$swing_guard_repo" || exit 1
  PRISM_DISABLE_SIGNAL_PUBLISH=1 PYTHONDONTWRITEBYTECODE=1 "$runner" -B -m tools.swing_offline_guard "$1" \\
    --root "$st/prism-live-oci" --proof "$proof/offline-live.json" \\
    --old "$old" --new "$sha" --production "$prod"
 )
}}
offline_live() {{ swing_guard check; }}
offline_begin() {{ swing_guard begin; }}
offline_verify() {{ swing_guard verify; }}
offline_end() {{ swing_guard end; }}
migrate() {{
 test "$1" = verify || return 1
 test "$(git -C "$swing_guard_repo" rev-parse HEAD)" = "$sha" || return 1
 test -z "$(git -C "$swing_guard_repo" status --porcelain --untracked-files=all --ignored=matching)" || return 1
 PRISM_DISABLE_SIGNAL_PUBLISH=1 PYTHONDONTWRITEBYTECODE=1 "$runner" -B "$R/books-check.py"
}}
"""
    texts['env.sh'] += env
    provider_hash = hashlib.sha256((migration / 'publish.py').read_bytes()).hexdigest()
    texts['books-check.py'] = (
        '"""Generated adapter for the verified migration provider."""\n'
        'import hashlib, sys\n'
        'from pathlib import Path\n'
        f'provider = Path({str(migration / "publish.py")!r})\n'
        f'if hashlib.sha256(provider.read_bytes()).hexdigest() != {provider_hash!r}:\n'
        '    sys.exit("SWING_BOOKS_BLOCKED PROVIDER_CHANGED")\n'
        f'sys.path.insert(0, {str(migration)!r})\n'
        f'sys.path.insert(0, {str(repo)!r})\n'
        'from tools.swing_book_guard import migration_main\n'
        'import importlib.util\n'
        'spec = importlib.util.spec_from_file_location("swing_migration", provider)\n'
        'publish = importlib.util.module_from_spec(spec)\n'
        'spec.loader.exec_module(publish)\n'
        'sys.exit(migration_main(publish))\n')
    # Install the activation barrier first and the environment last. A partial
    # installation cannot promote because offline_begin is then undefined.
    for name in ('activate.sh', 'switch.sh', 'local-post.sh', 'books-check.py', 'env.sh'):
        atomic_replace(wave / name, texts[name])


def audit_layout(wave, number, old_pin):
    """Reject a changed source layout before publishing a generated wave."""
    prepare = regular_text(wave / 'prepare.sh')
    render = regular_text(wave / 'render.py')
    precheck = regular_text(wave / 'precheck.sh')
    configure = regular_text(wave / 'configure.sh')
    switch = regular_text(wave / 'switch.sh')
    require(f'first/wave{number}"' in prepare and old_pin in prepare
            and 'paths.tsv' in prepare and 'ops/candidate' in prepare, 'PREPARE_VERSION')
    require(all(token in render for token in ('old,sha,prod', 'old[:8]', 'sha[:8]',
                                               'WorkingDirectory={prod}')), 'RENDER_VERSION')
    require(all(token in precheck for token in ('paths.tsv', 'WorkingDirectory', 'offline_live')),
            'PRECHECK_VERSION')
    require('tools.swing_services.units' in configure and '"$sha"' in configure,
            'UNIT_RENDER_VERSION')
    require(all(token in switch for token in ('WorkingDirectory', '"$prod"', '"$sha"',
                                               'offline_verify', 'offline_end')),
            'SWITCH_VERSION')


def generate(root, from_wave, repo, migration):
    """Create and integrate a new wave without executing any source scripts."""
    require(root.is_absolute() and root.resolve() == root and root.is_dir(), 'WAVE_ROOT')
    require(root.stat().st_uid == os.getuid() and from_wave >= 2, 'WAVE_ROOT_OWNER')
    base = root / f'wave{from_wave}'
    target = root / f'wave{from_wave + 1}'
    require(base.is_dir() and not base.is_symlink() and not os.path.lexists(target), 'WAVE_EXISTS')
    last = regular_text(base / 'local-post-ok').strip()
    require(SHA.fullmatch(last) and last == regular_text(base / 'final.sha').strip(), 'BASE_NOT_VERIFIED')
    names = ('activate', 'configure', 'stage', 'gate', 'switch', 'precheck', 'run-step',
             'run-ui', 'local-post')
    source = {name + '.sh': regular_text(base / (name + '.sh')) for name in names}
    source['env.sh'] = regular_text(base / 'env.sh')
    source['prepare.sh'] = regular_text(base / 'prepare.sh')
    for name in ('render.py', 'check-config.py', 'books-check.py', 'ui.py', 'ui-books.py',
                 'books-verify.mjs'):
        source[name] = regular_text(base / name)
        require(f'wave{from_wave}' not in source[name], 'FIXED_CODE_PATH')

    pins = set(re.findall(r'z+-ops-', source['switch.sh']))
    require(len(pins) == 1, 'PIN_LAYOUT')
    old_pin = pins.pop()
    new_pin = 'zzzz' + old_pin
    number = from_wave + 1
    result = {}
    for name in names:
        result[name + '.sh'] = source[name + '.sh'].replace(f'wave{from_wave}', f'wave{number}').replace(old_pin, new_pin)
    env = source['env.sh'].replace(f'wave{from_wave - 1}', f'wave{from_wave}')
    old_binding = f'R="$first/wave{from_wave}" ops="$first/wave{from_wave}" proof="$first/wave{from_wave}/proof"'
    new_binding = f'R="$first/wave{number}" ops="$first/wave{number}" proof="$first/wave{number}/proof"'
    result['env.sh'] = replace_once(env, old_binding, new_binding)
    prepare = source['prepare.sh'].replace(f'wave{from_wave - 1}', f'wave{from_wave}')
    prepare = replace_once(prepare, f'first/wave{from_wave}"', f'first/wave{number}"')
    prepare = replace_once(prepare, f'wave {from_wave} service', f'wave {number} service')
    require(len(re.findall(r'z+-ops-', prepare)) == 1, 'PREPARE_PIN')
    result['prepare.sh'] = re.sub(r'z+-ops-', old_pin, prepare, count=1)
    result.update({name: source[name] for name in ('render.py', 'check-config.py', 'books-check.py',
                                                  'ui.py', 'ui-books.py', 'books-verify.mjs')})
    # The original automation could retry an ambiguous promotion. This
    # one-shot entry point verifies CI and the scheduling window each time.
    result['go.sh'] = '''#!/bin/bash
set -euo pipefail
W="$(cd -- "$(dirname -- "$0")" && pwd -P)"
source "$W/env.sh"
bash "$R/run-step.sh" gate
left=$(( $(date -d "$(systemctl --user show prism-swing-health.timer -p NextElapseUSecRealtime --value)" +%s) - $(date +%s) ))
busy=$(systemctl --user list-units --state=active,activating --no-legend 'prism-watch-sync.service' 'prism-watch@*' 'prism-selected-paper*.service' 'prism-display-fred.service' 'prism-swing-health.service' 'prism-oci-monitor.service' | wc -l)
second=$((10#$(date +%S)))
(( left > 70 && busy == 0 && second >= 6 && second <= 25 )) || { echo 'Release window unavailable' >&2; exit 1; }
bash "$R/run-step.sh" activate
bash "$R/local-post.sh"
'''
    with tempfile.TemporaryDirectory(prefix='.swing-wave-build-', dir=root) as temp:
        wave = Path(temp) / f'wave{number}'
        wave.mkdir(mode=0o700)
        for name in ('prior', 'candidate', 'proof'):
            (wave / name).mkdir(mode=0o700)
        for name, body in result.items():
            path = wave / name
            path.write_text(body)
            path.chmod(0o700 if name == 'go.sh' else 0o600)
        integrate(wave, from_wave, repo, migration, base=base)
        audit_layout(wave, number, old_pin)
        require(not os.path.lexists(target), 'WAVE_EXISTS')
        os.rename(wave, target)
    return target



def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True, help='Generate the next wave under this directory')
    parser.add_argument('--from-wave', type=int, required=True)
    parser.add_argument('--repo', type=Path, required=True)
    parser.add_argument('--migration', type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        generate(args.root, args.from_wave, args.repo, args.migration)
    except GuardError as exc:
        print('SWING_ADAPTER_BLOCKED', str(exc), file=sys.stderr)
        return 1
    except (OSError, ValueError):
        print('SWING_ADAPTER_BLOCKED FILE_ERROR', file=sys.stderr)
        return 1
    print('SWING_ADAPTER_OK')
    return 0


if __name__ == '__main__':
    sys.exit(main())
