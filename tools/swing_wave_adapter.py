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
GUARD_OPS_SHA256 = 'a4fabbf25517aa01ba5ce997d35b8ed77561d16c75e3dae665e4ba3e99a0ae8c'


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


def guarded_ops(source):
    info = source.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid(), 'GUARD_OPS_FILE')
    raw = source.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == GUARD_OPS_SHA256, 'GUARD_OPS_HASH')
    text = raw.decode('utf-8')
    replacements = (
        ("assert prop('prism-oci-live.timer','UnitFileState')=='disabled'",
         "assert prop('prism-oci-live.timer','UnitFileState')=='enabled'"),
        ("assert prop('prism-oci-live.timer','ActiveState')=='inactive'",
         "assert prop('prism-oci-live.timer','ActiveState')=='active'"),
        ("assert prop('prism-oci-practice.timer','UnitFileState')=='enabled'",
         "assert prop('prism-oci-practice.timer','UnitFileState')=='disabled' and "
         "prop('prism-oci-practice.timer','ActiveState')=='inactive'"),
        # systemd unloads the disabled unit, so its watchdog can only be read from the file.
        ("    if short=='live':", "    if short=='practice':"),
    )
    for old, new in replacements:
        text = replace_once(text, old, new)
    return replace_once(text, 'live disabled', 'live enabled, practice disabled')


def timer_verify(enabled):
    return ('"$runner" -B -E -m tools.swing_wave_timer verify '
            '--candidate "$ops/candidate" --sysdir "$sys" --production "$prod" --sha "$sha"'
            + (' --enabled' if enabled else ''))


def integrate(wave, from_wave, repo, migration, guard_ops, new_timer=None, base=None):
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
    require(new_timer in (None, 'prism-kis-research'), 'NEW_TIMER')
    ops_source = guarded_ops(guard_ops)
    head = git(repo, 'rev-parse', 'HEAD')
    require(SHA.fullmatch(head) and not git(repo, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching'),
            'CANDIDATE_DIRTY')
    if new_timer:
        units = regular_text(repo / 'tools/swing_services/units.py')
        launch = regular_text(repo / 'tools/swing_services/launch.sh')
        require("'kis-research'" in units and 'tools.swing_research_bars' in launch
                and (repo / 'tools/swing_research_bars.py').is_file(), 'RESEARCH_CODE_MISSING')
    for name in ('swing_offline_guard.py', 'swing_book_guard.py'):
        require((repo / 'tools' / name).is_file(), 'GUARD_MISSING')
    files = ('env.sh', 'activate.sh', 'configure.sh', 'switch.sh', 'local-post.sh', 'books-check.py')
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
    pin_suffixes = re.findall(
        r'install -Dm600 "\$ops/candidate/\$u\.conf" "\$sys/\$u\.service\.d/\$\{pins\}(z+-ops-)\$v\.conf"',
        switch)
    require(len(pin_suffixes) == 1, 'SWITCH_PIN')
    pin_suffix = pin_suffixes[0]
    require(switch.count('offline_live\n') >= 1, 'WAVE_SWITCH')
    switch = switch.replace('offline_live\n', 'offline_verify\noffline_live\n', 1)
    switch = replace_once(switch, ' prism-oci-practice ', ' prism-oci-live ')
    switch = replace_once(switch, 'echo "$sha" > "$R/activated"',
                          'offline_end\necho "$sha" > "$R/activated"')
    ops_hash = hashlib.sha256(ops_source.encode()).hexdigest()
    switch = replace_once(switch, 'python3 "$dep/guard-ops.py"',
                          'test "$(sha256sum "$R/guard-ops.py" | cut -d \' \' -f1)" = '
                          + ops_hash + '\n"$runner" -B -E "$R/guard-ops.py"')
    if new_timer:
        configure = texts['configure.sh']
        timers = 'for f in "$ops"/candidate/*.timer;do cmp "$f" "$sys/$(basename "$f")";done'
        configure = replace_once(configure, timers, '''for f in "$ops"/candidate/*.timer;do
 name=$(basename "$f")
 if [[ "$name" = prism-kis-research.timer ]];then
  test ! -e "$sys/$name" && test ! -L "$sys/$name"
  test "$(systemctl --user show "$name" -p LoadState --value)" = not-found
 else
  cmp "$f" "$sys/$name"
 fi
done
for f in "$ops"/candidate/*.service;do
 name=$(basename "$f")
 if [[ "$name" = prism-kis-research.service ]];then
  test ! -e "$sys/$name" && test ! -L "$sys/$name"
  test "$(systemctl --user show "$name" -p LoadState --value)" = not-found
  test ! -e "$sys/prism-kis-research.service.d/archive.conf"
  test ! -L "$sys/prism-kis-research.service.d/archive.conf"
 else
  cmp "$ops/prior/$name" "$sys/$name"
 fi
done
test -f "$ops/candidate/prism-kis-research.service"
test -f "$ops/candidate/prism-kis-research.timer"
"$runner" -B -E -m tools.swing_wave_timer render --out "$ops/candidate/research-archive.conf"''')
        texts['configure.sh'] = configure
        install = 'install -m600 "$ops"/candidate/*.service "$sys/"'
        switch = replace_once(switch, install, install + '\n' + '''install -m600 "$ops/candidate/prism-kis-research.timer" "$sys/"
install -Dm600 "$ops/candidate/research-archive.conf" "$sys/prism-kis-research.service.d/archive.conf"''')
        reload = 'systemctl --user daemon-reload'
        switch = replace_once(switch, reload, reload + '\n' + timer_verify(False))
        post = texts['local-post.sh']
        finish = 'echo "$sha" > "$R/local-post-ok"'
        post = replace_once(post, finish, 'offline_end\n' + timer_verify(False) + '\n' +
                            'systemctl --user enable --now prism-kis-research.timer\n' +
                            timer_verify(True) + '\noffline_end\n' + finish)
        texts['local-post.sh'] = post
    if not new_timer:
        services = '''for f in "$ops"/candidate/*.service;do
 name=$(basename "$f")
 cmp "$ops/prior/$name" "$sys/$name"
done'''
        texts['configure.sh'] = replace_once(texts['configure.sh'],
            'for f in "$ops"/candidate/*.timer;do cmp "$f" "$sys/$(basename "$f")";done',
            services + '\n' + 'for f in "$ops"/candidate/*.timer;do cmp "$f" "$sys/$(basename "$f")";done')
    loop = 'for u in "${units[@]}" "${jobs[@]}" "${cover[@]}" prism-kis-titles prism-kis-compare;do'
    switch = replace_once(switch, loop,
                          'if [[ -f "$ops/candidate/prism-kis-research.service" ]];then jobs+=(prism-kis-research);fi\n' + loop)
    switch = replace_once(switch, 'install -m600 "$ops"/candidate/*.service "$sys/"',
                          'swing_ops_integrity\nswing_research_preinstall\n'
                          'install -m600 "$ops"/candidate/*.service "$sys/"')
    switch = replace_once(switch, 'for u in "${units[@]}";do\n install -Dm600 "$ops/candidate/$u.conf"', 'swing_ops_integrity\nswing_install_precheck\nfor u in "${units[@]}";do\n install -Dm600 "$ops/candidate/$u.conf"')
    if not new_timer:
        switch = replace_once(switch, 'systemctl --user daemon-reload',
                              'systemctl --user daemon-reload\nswing_research_existing_new')
    texts['configure.sh'] = replace_once(texts['configure.sh'],
        'echo "$sha" > "$R/configured"', 'swing_research_preinstall\necho "$sha" > "$R/configured"')
    if not new_timer:
        texts['local-post.sh'] = replace_once(texts['local-post.sh'], 'echo "$sha" > "$R/local-post-ok"',
            'swing_research_existing_new\necho "$sha" > "$R/local-post-ok"')
    check_config = regular_text(wave / 'check-config.py')
    check_config = replace_once(check_config, "assert count==46\n", '''research_service = orig / 'prism-kis-research.service'
research_timer = orig / 'prism-kis-research.timer'
assert research_service.is_file() == research_timer.is_file(), 'research pair'
assert count == (48 if research_service.is_file() else 46)
''')
    texts['check-config.py'] = check_config
    texts['switch.sh'] = switch
    texts['local-post.sh'] = replace_once(texts['local-post.sh'], 'echo "$sha" > "$R/local-post-ok"',
                                        'offline_end\necho "$sha" > "$R/local-post-ok"')
    env = f"""

{MARKER}
swing_guard_repo={shlex.quote(str(repo))}
swing_new_timer={shlex.quote(new_timer or "")}
swing_guard() {{
 (
  cd "$swing_guard_repo" || exit 1
  changes=
  if [[ -s "$R/rule-changes" ]];then changes=$(cat "$R/rule-changes") || exit 1; fi
  PRISM_DISABLE_SIGNAL_PUBLISH=1 PYTHONDONTWRITEBYTECODE=1 "$runner" -B -m tools.swing_offline_guard "$1" \\
    --root "$st/prism-live-oci" --proof "$proof/offline-live.json" \\
    --old "$old" --new "$sha" --production "$prod" ${{changes:+--changes "$changes"}}
 )
}}
swing_ops_integrity() {{
 test "$(sha256sum "$R/guard-ops.py" | cut -d ' ' -f1)" = {ops_hash}
}}
swing_timer() {{
 (
  cd "$swing_guard_repo" || exit 1
  PRISM_DISABLE_SIGNAL_PUBLISH=1 "$runner" -B -E -m tools.swing_wave_timer "$@"
 )
}}
swing_research_preinstall() {{
 if [[ "$swing_new_timer" = prism-kis-research ]];then
  for name in prism-kis-research.service prism-kis-research.timer prism-kis-research.service.d;do
   test ! -e "$sys/$name" && test ! -L "$sys/$name" || return 1
  done
  for name in prism-kis-research.service prism-kis-research.timer;do
   test "$(systemctl --user show "$name" -p LoadState --value)" = not-found || return 1
  done
 elif [[ -f "$ops/candidate/prism-kis-research.service" ]];then
  swing_timer verify --candidate "$ops/prior" --sysdir "$sys" \\
   --production "$HOME/prism-mi/release-${{old:0:8}}" --sha "$old" --enabled --existing
 fi
}}
swing_research_existing_new() {{
 if [[ -f "$ops/candidate/prism-kis-research.service" ]];then
  swing_timer verify --candidate "$ops/candidate" --sysdir "$sys" \\
   --production "$prod" --sha "$sha" --enabled --existing
 fi
}}
swing_install_precheck() {{
 swing_research_preinstall || return 1
 local -A seen=()
 while IFS=$'\t' read -r u dir file;do
  [[ "$u" =~ ^[a-zA-Z0-9@_.-]+$ ]] || return 1
  [[ -z "${{seen[$u]:-}}" ]] || return 1
  seen[$u]=1
  test "$dir" = "$HOME/prism-mi/release-${{old:0:8}}" || return 1
  cmp "$file" "$ops/prior/$u.conf" || return 1
  test "$(systemctl --user show "$u.service" -p DropInPaths --value | awk '{{print $NF}}')" = "$file" || return 1
  new_file="$sys/$u.service.d/${{pins}}{pin_suffix}$v.conf"
  test ! -e "$new_file" && test ! -L "$new_file" || return 1
 done < "$ops/paths.tsv" || return 1
 for u in "${{units[@]}}";do
  [[ "${{seen[$u]:-}}" = 1 ]] || return 1
 done
 for file in "$ops"/candidate/*.service "$ops"/candidate/*.timer;do
  name=$(basename "$file")
  if [[ "$swing_new_timer" = prism-kis-research && ( "$name" = prism-kis-research.service || "$name" = prism-kis-research.timer ) ]];then
   continue
  fi
  cmp "$ops/prior/$name" "$sys/$name" || return 1
 done
}}
offline_live() {{ swing_guard check; }}
offline_begin() {{ swing_ops_integrity && swing_install_precheck && swing_guard begin && swing_install_precheck; }}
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
    (wave / 'guard-ops.py').write_text(ops_source)
    (wave / 'guard-ops.py').chmod(0o600)
    # Install the activation barrier first and the environment last. A partial
    # installation cannot promote because offline_begin is then undefined.
    for name in ('activate.sh', 'configure.sh', 'switch.sh', 'local-post.sh', 'books-check.py', 'env.sh', 'check-config.py'):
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


def generate(root, from_wave, repo, migration, guard_ops, new_timer=None):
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
        integrate(wave, from_wave, repo, migration, guard_ops, new_timer, base=base)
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
    parser.add_argument('--guard-ops', type=Path, required=True)
    parser.add_argument('--new-timer', choices=('prism-kis-research',))
    args = parser.parse_args(argv)
    try:
        generate(args.root, args.from_wave, args.repo, args.migration, args.guard_ops, args.new_timer)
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
