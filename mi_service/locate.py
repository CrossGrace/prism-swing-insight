"""Where a store lives. One file moves every reader and writer to DB1 and back.

While `prism-agent-db1/unified.json` exists next to the old store folders, the paths listed in it
lead to DB1. Without the file every path stays as it is. tools/db1_locate.mjs applies the same rule.
The symbol registry moves with it: prism-agent-db1/registry.json replaces the watchlist's symbols.json.
A file that cannot be read stops the caller: guessing could split new data over two places.
"""
import json
import os
from pathlib import Path

DB1 = 'prism-agent-db1'
SWITCH = DB1+'/unified.json'
REGISTRY = DB1+'/registry.json'


def setting(path):
    """(state folder, setting) that apply to a path, or None while the old places are in use."""
    for base in Path(path).absolute().parents:
        try:
            raw = (base/SWITCH).read_bytes()
        except (FileNotFoundError, NotADirectoryError):
            continue
        value = json.loads(raw)
        try:
            pairs = list(value['stores'].items())
            valid = value['version'] == 1 and pairs and all(
                part and not part.startswith('/') and '..' not in part.split('/') for pair in pairs for part in pair)
        except (AttributeError, KeyError, TypeError):
            valid = False
        if not valid:
            raise ValueError('INVALID_DB1_SETTING')
        return base, value
    return None


def locate(path):
    path = Path(path)
    found = setting(path)
    if found:
        base, value = found
        name = path.absolute().relative_to(base).as_posix()
        for old, new in value['stores'].items():
            if name == old or name.startswith(old+'/'):
                return base/DB1/(new+name[len(old):])
    return path


def small(db):
    """The store is in the small form of dbv1/compact.sql: db1_raw, db1_bars and db1_sets are views without a rowid."""
    return db.execute("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='db1_received'").fetchone() is not None


def symbols(path):
    """{code: name} shown and traded on the dashboard. `path` is the watchlist's symbols.json.

    Research symbols are in the same DB1 registry with another role and never appear here.
    """
    found = setting(path)
    if not found:
        return json.loads(Path(path).read_bytes()) if Path(path).is_file() else {}
    rows = json.loads((found[0]/REGISTRY).read_bytes())['symbols']
    return {code: row['name'] for code, row in rows.items() if row['role'] == 'watch'}


def left(path):
    """{code: {name, left}} of the stocks taken off the watchlist, with the day. Their records stay and stay readable."""
    found = setting(path)
    if not found:
        return {}
    rows = json.loads((found[0]/REGISTRY).read_bytes())['symbols']
    return {code: dict(name=row['name'], left=row['left']) for code, row in rows.items() if row['role'] == 'left'}


def gone(path):
    """The codes of `left` for a scheduled job. An unreadable registry takes no stock away, so the job runs as before."""
    try:
        return tuple(left(path))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return ()


def move(path, code, day=None):
    """Take a stock off the watchlist on `day`, or bring it back without one. The row and its sealed periods stay."""
    found = setting(path)
    if not found:
        raise ValueError('DB1_NOT_IN_USE')
    file = found[0]/REGISTRY
    value = json.loads(file.read_bytes())
    row = value['symbols'].get(code, {})
    if row.get('role') != ('watch' if day else 'left'):
        raise ValueError('UNKNOWN_SYMBOL')
    row.pop('left', None)
    row.update(dict(role='left', left=day) if day else dict(role='watch'))
    replace(file, value)


def register(path, names):
    """Add dashboard symbols to the DB1 registry. Nothing to do while the old places are in use."""
    found = setting(path)
    if not found:
        return
    file = found[0]/REGISTRY
    value = json.loads(file.read_bytes())
    for code, name in names.items():
        row = value['symbols'].setdefault(code, dict(name=name, role='watch', sealed=[]))
        if row['role'] != 'watch' or row['name'] != name:
            raise ValueError('IDENTITY_CONFLICT')
    replace(file, value)


def replace(file, value):
    part = file.with_name(file.name+'.part')
    with open(part, 'w', opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
        json.dump(value, stream, ensure_ascii=False, indent=1)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(part, file)
