"""Export read-only KIS minute bars to a Policy Lab file."""

from __future__ import annotations

import argparse
import json
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from swing_insight.__main__ import _krx_minute_sessions
from swing_insight.kis_minutes import KISMinuteClient
from swing_insight.minute_simulator import continuous_session_last_minute


def _same_day_closed(schedule: list[tuple[str, str, str]], now: datetime) -> bool:
    day = now.date().isoformat()
    return any(session == day and now.strftime("%H%M%S") >= closing for session, _, closing in schedule)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticker", choices=("010060", "010120"), default="010060")
    parser.add_argument("--start", type=date.fromisoformat, default=date(2026, 9, 11))
    parser.add_argument("--end", type=date.fromisoformat, default=date(2026, 11, 27))
    parser.add_argument("--validation-start", type=date.fromisoformat, default=date(2026, 11, 6))
    parser.add_argument("--completed-today", action="store_true", help="Allow today's actual completed KRX session.")
    parser.add_argument("--out", type=Path, required=True, help="New local JSON file")
    args = parser.parse_args()
    now = datetime.now(ZoneInfo("Asia/Seoul"))
    if (not args.start < args.validation_start <= args.end <= now.date()
        or (args.end == now.date() and not args.completed_today)):
        parser.error("Expected start < validation-start <= end before today, or opt in to a completed session today.")
    if args.out.exists():
        parser.error("Choose a new output file.")

    schedule = _krx_minute_sessions(args.start, args.end)
    if args.end == now.date() and not _same_day_closed(schedule, now):
        parser.error("Today's scheduled KRX session must be closed before collecting it.")
    split = args.validation_start.isoformat()
    if len(schedule) > 150 or not any(day < split for day, _, _ in schedule) or not any(
        day >= split for day, _, _ in schedule
    ):
        parser.error("Expected 2–150 KRX sessions with data on both sides of the split.")
    try:
        client = KISMinuteClient()
        client.ensure_token()
        sessions = []
        for day, opening, closing in schedule:
            bars = client.fetch_session_minute_bars(
                args.ticker, day, opening=opening, closing=closing, strict_coverage=True,
            )
            last = continuous_session_last_minute(closing)
            sessions.append([day, [
                [bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume]
                for bar in bars if bar.time <= last
            ]])
        source = {"version": 1, "ticker": args.ticker, "validationStart": split, "sessions": sessions}
        encoded = json.dumps(source, separators=(",", ":"), allow_nan=False)
        with args.out.open("x", encoding="utf-8") as stream:
            stream.write(encoded)
    except (OSError, ValueError) as error:
        parser.exit(2, f"{error}\n")
    print(f"Exported {len(sessions)} KRX sessions to {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
