"""Supported archive slots only. A role never enables trading."""
from hashlib import sha256
import json
from pathlib import Path

raw = Path(__file__).with_name('universe.json').read_bytes()
REGISTRY_HASH = sha256(raw).hexdigest()
registry = json.loads(raw)
symbols = registry['symbols']
PRIMARY = tuple(r['ticker'] for r in symbols if r['archive'] == 'primary' and r['status'] == 'active')
TARGETS = tuple(r['ticker'] for r in symbols if r['archive'] == 'research'
                and r['status'] == 'pending' and r['roles'] == ['research'])
if (registry['version'] != 1 or len(set(PRIMARY + TARGETS)) != len(symbols)
        or not all(len(k) == 6 and k.isascii() and k.isdigit() for k in PRIMARY + TARGETS)):
    raise ValueError('INVALID_REGISTRY')
