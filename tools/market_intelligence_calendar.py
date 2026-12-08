"""Build a calendar for the daily collector or a bounded historical import."""
import argparse
from datetime import date, datetime, timedelta
import json
from zoneinfo import ZoneInfo

import pandas_market_calendars as mcal


def sessions(start, end):
    krx = mcal.get_calendar("XKRX").schedule(start, end)
    nyse = mcal.get_calendar("NYSE").schedule(start - timedelta(days=15), end)
    return [
        {
            "date": session.date().isoformat(),
            "marketOpen": row.market_open.isoformat(),
            "usSession": str(closes.index[-1].date()),
            "usClose": closes.iloc[-1].market_close.isoformat(),
        }
        for session, row in krx.iterrows()
        if not (closes := nyse[nyse.market_close < row.market_open]).empty
    ]


if __name__ == "__main__":
    today = datetime.now(ZoneInfo("Asia/Seoul")).date()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start", type=date.fromisoformat, default=today)
    parser.add_argument("--end", type=date.fromisoformat, default=today)
    args = parser.parse_args()
    if not timedelta(0) <= args.end - args.start <= timedelta(days=370):
        parser.error("Choose an ordered date range of at most 371 days.")
    print(json.dumps(sessions(args.start, args.end)))
