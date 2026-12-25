"""A second copy of the daily backup on another disk.

    python -B -m tools.offsite_backup --to /mnt/d/PRISM/db1 [--apply]

Takes the newest verified set of `tools.watchlist backup`, adds snapshots of the two stores that set leaves out
(research minutes, chart series), compresses them and compares every file with its source after writing.
Account and order records, keys and approval files are never copied: the other disk has no private permissions.
Keeps the last 7 sets and the last set of every week. Without --apply nothing is written.
A failure here changes neither the daily backup nor any store. Output has names and sizes only.
"""
import argparse
from datetime import datetime
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

from mi_service.locate import DB1, locate
from mi_service.store import KST
from tools.watch_prices import HOME
from tools.watchlist import read, verified_backup, verify_copy

NAME = re.compile(r'([0-9]{8})-[0-9]{6}')
# Named one by one, so that a new file in the daily set is not copied before someone decides it may be.
SHARED = {'prices.sqlite', 'legacy.sqlite', 'reference.sqlite', 'flows.sqlite', 'minutes.sqlite', 'company.sqlite',
          'summary.sqlite', 'gathered.sqlite', 'records.tar.gz'}
KEEP = 7
BLOCK = 1024*1024
SHARED.add('policy.sqlite')      # Registered policies and their paper results. No account data.


class Refused(Exception):
    """The copy is not possible now. Nothing was published."""


def need(ok, reason):
    if not ok:
        raise Refused(reason)


def extras(home):
    """Stores outside the daily set. A store that does not exist yet is left out."""
    found = {'research.sqlite': locate(home.parent/'prism-minute-archive-research/market/mi.sqlite3'),
             'chart.sqlite': home.parent/DB1/'stores/chart/mi.sqlite3'}
    return {name: path for name, path in found.items() if path.is_file()}


def newest(root):
    for folder in sorted(root.glob('????????-??????'), reverse=True):
        if NAME.fullmatch(folder.name) and verified_backup(folder):
            return folder
    raise Refused('NO_VERIFIED_BACKUP')


def other_disk(target, home):
    """An unplugged or unmounted disk would look like an empty folder on the first disk."""
    place = target
    while not place.exists():
        place = place.parent
    need(place.is_dir() and place.stat().st_dev != home.stat().st_dev, 'SAME_DISK')
    return place


def pack(source, dest):
    """Compress and return the hash of the original bytes. A .gz file is stored as it is."""
    seen = hashlib.sha256()
    with source.open('rb') as src, dest.open('xb') as raw:
        out = raw if source.suffix == '.gz' else gzip.GzipFile(filename='', mode='wb', fileobj=raw, compresslevel=2, mtime=0)
        while chunk := src.read(BLOCK):
            seen.update(chunk)
            out.write(chunk)
        if out is not raw:
            out.close()
        raw.flush()
        os.fsync(raw.fileno())
        os.posix_fadvise(raw.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)     # The check below must read the disk.
    return seen.hexdigest()


def unpacked(file, name):
    seen = hashlib.sha256()
    with (file.open('rb') if name.endswith('.gz') else gzip.open(file)) as stream:
        while chunk := stream.read(BLOCK):
            seen.update(chunk)
    return seen.hexdigest()


def stored(folder):
    """The manifest of a complete copy made by this program, or None. Contents are checked when written."""
    try:
        manifest = json.loads((folder/'manifest.json').read_bytes())
        files = {row['file'] for row in manifest['files'].values()}
        same = manifest['version'] == 1 and {f.name for f in folder.iterdir()} == files | {'manifest.json'}
        return manifest if same and all((folder/row['file']).stat().st_size == row['size']
                                        for row in manifest['files'].values()) else None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None


def expired(names):
    """Sets to remove: older than the newest 7 and not the last one of their week."""
    names, weeks, old = sorted(names, reverse=True), set(), []
    for i, name in enumerate(names):
        week = datetime.strptime(name[:8], '%Y%m%d').isocalendar()[:2]
        if i >= KEEP and week in weeks:
            old.append(name)
        weeks.add(week)
    return old


def discard(folder, names):
    for name in names:
        (folder/name).unlink()
    folder.rmdir()


def copy(target, *, apply=False, home=None, at=None):
    home, at = home or HOME, at or datetime.now(KST)
    need(at.weekday() > 4 or not 8 <= at.hour < 16, 'MARKET_HOURS')
    place = other_disk(target, home)
    source = newest(home/'backups')
    out = target/source.name
    if stored(out):
        print('ALREADY_COPIED', source.name)
        return 0
    need(not os.path.lexists(out), 'UNKNOWN_FOLDER')
    files = {name: source/name for name in sorted(read(source/'manifest.json')) if name in SHARED}
    more = extras(home)
    size = sum(path.stat().st_size for path in [*files.values(), *more.values()])
    need(shutil.disk_usage(place).free > size + 1024**3, 'SPACE')
    print(source.name, ' '.join([*files, *more]), size//BLOCK, 'MB before compression')
    if not apply:
        print('NOT_APPLIED')
        return 0
    target.mkdir(parents=True, exist_ok=True)
    part = target/('.partial-'+source.name)
    if part.exists():                           # Left by an interrupted run of this program.
        discard(part, [f.name for f in part.iterdir()])
    part.mkdir()
    rows = {}
    with tempfile.TemporaryDirectory(dir=home/'backups', prefix='.offsite-') as tmp:
        for name, path in more.items():
            verify_copy(path, Path(tmp)/name)
            files[name] = Path(tmp)/name
        known = read(source/'manifest.json')
        for name, path in files.items():
            file = name if name.endswith('.gz') else name+'.gz'
            sha = pack(path, part/file)
            need(sha == known.get(name, sha), 'SOURCE_CHANGED')
            need(unpacked(part/file, name) == sha, 'COPY_DIFFERS')
            rows[name] = dict(file=file, sha256=sha, size=(part/file).stat().st_size)
    with (part/'manifest.json').open('x') as stream:
        json.dump(dict(version=1, files=rows), stream, indent=1)
        stream.flush()
        os.fsync(stream.fileno())
    part.rename(out)
    need(stored(out), 'PUBLICATION')
    print('COPY_VERIFIED', source.name, sum(row['size'] for row in rows.values())//BLOCK, 'MB')
    # Only complete copies made by this program are counted and removed.
    kept = {f.name: manifest for f in target.iterdir() if NAME.fullmatch(f.name) and (manifest := stored(f))}
    for name in expired(kept):
        discard(target/name, [*(row['file'] for row in kept[name]['files'].values()), 'manifest.json'])
        print('REMOVED', name)
    return 0


def main(argv=None):
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--to', type=Path, required=True)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args(argv)
    try:
        return copy(args.to.absolute(), apply=args.apply)
    except Refused as exc:
        # A start delayed into market hours is not a failure: the next evening copies the newest set.
        print(exc)
        return 0 if str(exc) == 'MARKET_HOURS' else 1


if __name__ == '__main__':
    sys.exit(main())
