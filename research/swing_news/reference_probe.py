"""R1. One operator-requested Search quota and quality probe. Never scheduled."""
from contextlib import closing
from datetime import datetime, timezone
from http.client import HTTPSConnection
import json
import os
import sys

from . import snapshot as s
from .store import canonical, store

DAY = '2026-09-14'


def dispatch(key, request):
    # One HTTPS POST with no proxy, redirect, retry or user-supplied destination.
    with closing(HTTPSConnection('api.perplexity.ai', timeout=30)) as conn:
        conn.request('POST', '/search', canonical(request).encode(),
                     {'Content-Type': 'application/json', 'Authorization': 'Bearer '+key})
        with conn.getresponse() as response:
            if response.status != 200:
                raise ValueError('PROVIDER_UNAVAILABLE')
            raw = response.read(2_000_001)
            if len(raw) > 2_000_000:
                raise ValueError('RESPONSE_LIMIT')
            return json.loads(raw), response.headers


def probe(db, now, send_once):
    """Check the last receipt only as a floor. Today's quota comes from the server."""
    prior = s.audit()
    used = prior.get('historicalUsed')
    if (prior['reason'] != 'SHARED_LEDGER_MISSING' or prior.get('historicalLimit') != s.LIMIT
            or type(used) is not int or not 0 < used < s.LIMIT
            or prior.get('historicalRemaining') != s.LIMIT-used
            or not 0 <= (now-datetime.fromisoformat(prior['lastObserved'])).total_seconds() <= 14*86400):
        raise ValueError('NO_PROBE_BUDGET')
    return s.pilot(db, DAY, {DAY: ['010060']}, None, send_once, now, probe_floor=used)


def main():
    if sys.argv[1:] != ['--probe-reference-once']:
        raise SystemExit('Explicit one-time authorization required')
    key = os.environ.get('PERPLEXITY_API_KEY', '').strip()
    if not key or not key.isascii() or any(ch.isspace() for ch in key):
        raise SystemExit('Search credential unavailable')
    os.umask(0o077)
    with closing(store()) as db:
        result = probe(db, datetime.now(timezone.utc), lambda data: dispatch(key, data))
    print(canonical(result))
    return int(result['status'] == 'STOP_FAILED')


if __name__ == '__main__':
    sys.exit(main())
