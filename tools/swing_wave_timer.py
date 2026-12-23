"""Render and verify the single approved Swing research timer installation."""
import argparse
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys

from tools.swing_offline_guard import GuardError, require

NAME = 'prism-kis-research'
SOURCE = 'prism-swing-archive.service'
KEY = 'PRISM_CHART_ARCHIVE'


def properties(unit, names):
    result = subprocess.run(['systemctl', '--user', 'show', unit, *sum((['-p', n] for n in names), [])],
                            capture_output=True, text=True, timeout=10, check=False)
    require(result.returncode == 0, 'TIMER_SYSTEMD')
    values = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
    if 'ExecCondition' in names:
        values.setdefault('ExecCondition', '')  # systemd prints no line for an unset condition
    require(all(n in values for n in names), 'TIMER_PROPERTY')
    return values


def archive_value(values):
    matches = [item.split('=', 1)[1] for item in shlex.split(values)
               if item.startswith(KEY + '=')]
    require(len(matches) == 1, 'ARCHIVE_ENV')
    value = matches[0]
    require(Path(value).is_absolute() and not any(ord(c) < 32 or ord(c) == 127 for c in value),
            'ARCHIVE_PATH')
    return value


def archive_config(value):
    escaped = value.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%')
    return '[Service]\nEnvironment="' + KEY + '=' + escaped + '"\n'


def source_config(props=properties):
    return archive_config(archive_value(props(SOURCE, ('Environment',))['Environment']))


def render(path, props=properties):
    require(path.name == 'research-archive.conf' and path.is_absolute()
            and path.parent.resolve() == path.parent, 'ARCHIVE_OUTPUT')
    content = source_config(props)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as stream:
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())


def regular(path):
    require(path.parent.resolve() == path.parent, 'TIMER_PATH')
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid(), 'TIMER_FILE')
    return path.read_bytes()


def verify(candidate, sysdir, production, sha, enabled=False, props=properties, existing=False):
    require(re.fullmatch(r'[0-9a-f]{40}', sha or ''), 'TIMER_SHA')
    for ext in ('service', 'timer'):
        name = NAME + '.' + ext
        require(regular(candidate / name) == regular(sysdir / name), 'TIMER_CONTENT')
        row = props(name, ('LoadState', 'FragmentPath'))
        require(row['LoadState'] == 'loaded' and row['FragmentPath'] == str(sysdir / name),
                'TIMER_FRAGMENT')
    archive = sysdir / (NAME + '.service.d') / 'archive.conf'
    expected = source_config(props).encode() if existing else regular(candidate / 'research-archive.conf')
    require(regular(archive) == expected == source_config(props).encode(), 'ARCHIVE_CONTENT')
    service = props(NAME + '.service', ('WorkingDirectory', 'ExecStart', 'ExecCondition',
                                        'DropInPaths', 'Environment'))
    require(service['WorkingDirectory'] == str(production) and
            sha in service['ExecStart'] + service['ExecCondition'] and
            shlex.split(service['DropInPaths']) == [str(archive)] and
            archive_value(service['Environment']) ==
            archive_value(props(SOURCE, ('Environment',))['Environment']), 'ARCHIVE_PIN')
    timer = props(NAME + '.timer', ('ActiveState', 'UnitFileState', 'Triggers'))
    require(timer['Triggers'].split() == [NAME + '.service'], 'TIMER_TRIGGER')
    require((timer['ActiveState'], timer['UnitFileState']) ==
            (('active', 'enabled') if enabled else ('inactive', 'disabled')), 'TIMER_STATE')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    sub.add_parser('render').add_argument('--out', type=Path, required=True)
    check = sub.add_parser('verify')
    for name in ('candidate', 'sysdir', 'production'):
        check.add_argument('--' + name, type=Path, required=True)
    check.add_argument('--sha', required=True)
    check.add_argument('--enabled', action='store_true')
    check.add_argument('--existing', action='store_true')
    args = parser.parse_args(argv)
    try:
        if args.action == 'render':
            render(args.out)
        else:
            verify(args.candidate, args.sysdir, args.production, args.sha, args.enabled, existing=args.existing)
    except (OSError, ValueError, GuardError, subprocess.SubprocessError):
        print('SWING_TIMER_BLOCKED', file=sys.stderr)
        return 1
    print('SWING_TIMER_OK', args.action)
    return 0


if __name__ == '__main__':
    sys.exit(main())
