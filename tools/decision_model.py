"""Per-symbol preopen preference with the original shared default. The standalone writer has no inference or broker imports."""
import fcntl
import json
import os
from pathlib import Path
import sys
import tempfile


WATCH_ROOT = Path.home()/'.local/state/prism-watchlist'
CATALOG = json.loads((Path(__file__).resolve().parents[1] /
                      'dashboard/swing/policy-lab/runtime/decision-models.json').read_bytes())
DEFAULT = CATALOG['models'][0]
FILE = 'decision-model.json'


def validate(model, effort):
    if not any(model == m['id'] for m in CATALOG['models']) or effort not in CATALOG['efforts']:
        raise ValueError('invalid decision model')


def checked(item):
    if (not isinstance(item, dict) or set(item) != {'model','effort','revision'}
            or type(item['revision']) is not int or not 0 <= item['revision'] < 2**53):
        raise ValueError('invalid decision preference')
    validate(item['model'], item['effort'])
    return item


def preference_path(root, ticker):
    if ticker is None:
        return root/FILE
    if ticker not in ('010060','005850','005930'):
        raise ValueError('invalid preference symbol')
    return root/f'decision-model-{ticker}.json'


def selection(root, ticker=None):
    if not root.is_dir() or root.is_symlink():
        raise ValueError('unavailable decision directory')
    path = preference_path(root, ticker)
    try:
        stat = path.lstat()
    except FileNotFoundError:
        if ticker is not None:
            return selection(root)
        return dict(model=DEFAULT['id'], effort=DEFAULT['effort'], revision=0)
    if path.is_symlink() or not path.is_file() or stat.st_size > 512:
        raise ValueError('invalid decision file')
    record = checked(json.loads(path.read_bytes()))
    if not record['revision']:
        raise ValueError('invalid decision revision')
    return record


def change(root, item, ticker=None):
    checked(item)
    # Serialize browser tabs and processes. Readers see only complete replacements.
    fd = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if selection(root, ticker)['revision'] != item['revision']:
            raise ValueError('stale preference')
        updated = checked(dict(item, revision=item['revision']+1))
        tmp = tempfile.NamedTemporaryFile(dir=root, delete=False, mode='w')
        try:
            with tmp:
                json.dump(updated, tmp)
                tmp.flush()
                os.fsync(tmp.fileno())
            os.replace(tmp.name, preference_path(root, ticker))
            os.fsync(fd)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        return updated
    finally:
        os.close(fd)


if __name__ == '__main__':
    print(json.dumps(change(Path(sys.argv[1]), json.loads(sys.argv[2]), *sys.argv[3:])))
