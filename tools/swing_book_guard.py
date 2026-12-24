"""Verify the migrated paper books without a year-end date cutoff.

The migration provider supplies the authenticated original manifest and the
locked current trees. Existing historical files remain immutable except for
the explicitly refreshed top-level book summaries.
"""
from datetime import date, datetime
from pathlib import Path, PurePosixPath
import re
import sys

from tools.swing_offline_guard import KST, GuardError, proof_path, read_proof, require, save_proof

# The first day added after the original migration manifest was frozen.
FIRST_ADDED = date(2026, 12, 22)
DATED = re.compile(r'(?:morning|inputs|sessions|days|covers?)/(\d{4}-\d{2}-\d{2})(?:/[^/]+(?:/[^/]+)*|\.json)')
REFRESHED = frozenset(('r4.json', 'r4-status.json', 's1.json', 's1-status.json', 'scheduled.json'))
# The user made R5 the representative OCI paper book on 2026-12-24. Its two files are newer than the manifest.
R5_BOOK = {'010060': frozenset(('r5.json', 'r5-status.json'))}


def dated_addition(name, today, first=FIRST_ADDED):
    if not isinstance(name, str) or '\\' in name:
        return False
    path = PurePosixPath(name)
    if path.is_absolute() or any(part in ('', '.', '..') for part in name.split('/')):
        return False
    match = DATED.fullmatch(name)
    if not match:
        return False
    try:
        day = date.fromisoformat(match.group(1))
    except ValueError:
        return False
    return first <= day <= today


def check_tree(base, current, today, first=FIRST_ADDED, extra=frozenset(), chosen=False):
    require(isinstance(base, dict) and base and isinstance(current, dict) and current,
            'BOOKS_MISSING')
    gone = set(base) - set(current)
    added = set(current) - set(base)
    edited = {name for name in base if name in current and base[name] != current[name]}
    require(not gone, 'BOOKS_REMOVED')
    require(all(name in extra or dated_addition(name, today, first) for name in added), 'BOOKS_UNEXPECTED_ADDITION')
    require(edited <= REFRESHED | ({'selection.json'} if chosen else set()), 'BOOKS_HISTORY_EDITED')
    return len(added), len(edited)


def r5_chosen(home, ticker):
    """Only a valid paper-only choice of R5 may replace the migrated selection."""
    from tools.selected_paper import selection
    try:
        return selection(home, ticker)['policy'] == 'r5'
    except (OSError, ValueError, KeyError, TypeError):
        return False


def migration_check(provider, today):
    original, changes = provider.expected()
    updated = {**original, **changes}
    daily = {f'prism-watchlist/{ticker}/prices.json' for ticker in provider.POLICIES}
    daily.add('prism-watchlist/market/mi.sqlite3')
    with provider.ExitStack() as stack:
        provider.locks(stack, provider.LIVE, exclusive=True)
        moved = {name for name, digest in original.items()
                 if '/forward/' not in name and provider.sha(provider.LIVE / name) != digest}
        require(moved <= daily, 'BOOKS_UNEXPECTED_STATE')
        trees = {ticker: provider.tree(provider.LIVE / provider.WATCH / ticker / 'forward')
                 for ticker in provider.POLICIES}
    for ticker, current in trees.items():
        check_tree(provider.entries(ticker, updated), current, today, extra=R5_BOOK.get(ticker, frozenset()),
                   chosen=ticker in R5_BOOK and r5_chosen(provider.LIVE / provider.WATCH, ticker))
    return trees


def migration_main(provider, argv=None):
    args = sys.argv[1:] if argv is None else argv
    if args and (len(args) != 2 or args[0] not in ('save', 'same')):
        print('SWING_BOOKS_BLOCKED ARGUMENTS', file=sys.stderr)
        return 1
    try:
        trees = migration_check(provider, datetime.now(KST).date())
        if args:
            path = proof_path(Path(args[1]), provider.LIVE)
            if args[0] == 'save':
                save_proof(path, trees)
            else:
                require(read_proof(path, limit=64 * 1024 * 1024) == trees, 'BOOKS_CHANGED_DURING_SWITCH')
    except GuardError as exc:
        print('SWING_BOOKS_BLOCKED', str(exc), file=sys.stderr)
        return 1
    except Exception:
        print('SWING_BOOKS_BLOCKED UNKNOWN', file=sys.stderr)
        return 1
    print('SWING_BOOKS_OK')
    return 0
