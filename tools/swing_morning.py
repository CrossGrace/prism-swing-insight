"""The AI plan of another live stock: the pinned session of R5, with the last price of this stock.

    python -B -m tools.swing_morning --symbol 005850

One process per stock. tools/r5_session.py always asks for the last price of OCI, and nothing else in it depends on the
stock. This file is part of the approval of every other stock. OCI does not use it.
"""
import argparse
from datetime import datetime
import os
import sys

from mi_service.store import KST
from tools import r5_session, swing_preflight
from tools.swing_live_symbols import NAMES


def plan(ticker, clock, **options):
    if ticker == swing_preflight.OCI or ticker not in NAMES:
        raise ValueError('ticker')
    anchor = swing_preflight.anchor
    swing_preflight.anchor = lambda previous, at: anchor(previous, at, ticker)
    try:
        return r5_session.run(ticker, clock, **options)
    finally:
        swing_preflight.anchor = anchor


def main(argv=None):
    """Exit code 6: the AI was asked and there is no plan, so another start changes nothing. An error ends with 1."""
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--symbol', required=True, choices=[t for t in NAMES if t != swing_preflight.OCI])
    ticker = parser.parse_args(argv).symbol
    print(NAMES[ticker], flush=True)
    return 6 if plan(ticker, lambda: datetime.now(KST)) else 0


if __name__ == '__main__':
    sys.exit(main())
