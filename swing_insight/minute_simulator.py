"""Minute-level execution sensitivity for unchanged daily swing signals.

This module compares the existing daily replay's entries with a minute-resolved
exit path. It is a research diagnostic, not a portfolio backtest or live-fill
simulator.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import date, datetime
from statistics import median
from typing import Any, Mapping, Sequence

from swing_insight.simulator import ReplayPolicy


class MinuteDataUnavailable(ValueError):
    """Minute data is absent, malformed, duplicated or does not cover the session."""


@dataclass(frozen=True)
class MinuteBar:
    date: str
    time: str
    open: float
    high: float
    low: float
    close: float
    volume: float


def _number(value: Any, *, field: str, allow_zero: bool = False) -> float:
    try:
        result = float(str(value).replace(",", ""))
    except (TypeError, ValueError) as exc:
        raise MinuteDataUnavailable(f"INVALID_MINUTE_{field.upper()}") from exc
    if not math.isfinite(result) or result < 0 or (result == 0 and not allow_zero):
        raise MinuteDataUnavailable(f"INVALID_MINUTE_{field.upper()}")
    return result


def normalize_minute_session(rows: Sequence[Mapping[str, Any]], expected_date: str
                             ) -> list[MinuteBar]:
    """Validate one KIS session and return de-duplicated bars in time order."""
    try:
        day = date.fromisoformat(expected_date).isoformat()
    except (TypeError, ValueError) as exc:
        raise MinuteDataUnavailable("INVALID_MINUTE_DATE") from exc
    if not isinstance(rows, Sequence) or isinstance(rows, (str, bytes)) or not rows:
        raise MinuteDataUnavailable("EMPTY_MINUTE_SESSION")

    by_time: dict[str, MinuteBar] = {}
    for row in rows:
        if not isinstance(row, Mapping):
            raise MinuteDataUnavailable("INVALID_MINUTE_ROW")
        row_date = row.get("date", day)
        if row_date != day:
            raise MinuteDataUnavailable("MINUTE_DATE_MISMATCH")
        time_text = row.get("time")
        if not isinstance(time_text, str) or len(time_text) != 6 or not time_text.isdigit():
            raise MinuteDataUnavailable("INVALID_MINUTE_TIME")
        try:
            datetime.strptime(time_text, "%H%M%S")
        except ValueError as exc:
            raise MinuteDataUnavailable("INVALID_MINUTE_TIME") from exc
        if not "090000" <= time_text <= "153000":
            raise MinuteDataUnavailable("MINUTE_OUTSIDE_REGULAR_SESSION")

        o = _number(row.get("open"), field="open")
        h = _number(row.get("high"), field="high")
        low = _number(row.get("low"), field="low")
        c = _number(row.get("close"), field="close")
        volume = _number(row.get("volume"), field="volume", allow_zero=True)
        if low > min(o, c) or h < max(o, c) or low > h:
            raise MinuteDataUnavailable("INCONSISTENT_MINUTE_OHLC")
        bar = MinuteBar(day, time_text, o, h, low, c, volume)
        previous = by_time.get(time_text)
        if previous is not None and previous != bar:
            raise MinuteDataUnavailable("CONFLICTING_DUPLICATE_MINUTE")
        by_time[time_text] = bar

    result = [by_time[key] for key in sorted(by_time)]
    if result[0].time > "091000" or result[-1].time < "150000":
        raise MinuteDataUnavailable("INCOMPLETE_MINUTE_SESSION")
    return result


def _minute_exit(bar: MinuteBar, buy_price: float, policy: ReplayPolicy
                 ) -> tuple[float, str] | None:
    stop = buy_price * (1 - policy.stop_loss_pct / 100)
    take = buy_price * (1 + policy.take_profit_pct / 100)
    if bar.open <= stop:
        return bar.open, "STOP_GAP"
    if bar.open >= take:
        return take, "TAKE_GAP_CAPPED"
    if bar.low <= stop and bar.high >= take:
        # A one-minute OHLC still cannot establish event order.
        return stop, "STOP_FIRST_OR_COLLISION"
    if bar.low <= stop:
        return stop, "STOP"
    if bar.high >= take:
        return take, "TAKE"
    return None


def replay_minute_execution(*, daily_trade: Mapping[str, Any],
                            daily_stock: Mapping[str, Mapping[str, Any]],
                            session_dates: Sequence[str],
                            minute_bars_by_date: Mapping[str, Sequence[MinuteBar]],
                            policy: ReplayPolicy) -> dict[str, Any]:
    """Resolve a daily replay trade's exit using minute bars.

    The signal and entry date are fixed from the daily replay. The entry reference
    stays at the same daily open, with the same fee/slippage assumptions. Minute
    bars decide only the first stop/take event and the final time exit.
    """
    entry_date = daily_trade.get("entry_date")
    signal_date = daily_trade.get("signal_date")
    if not isinstance(entry_date, str) or not isinstance(signal_date, str):
        raise MinuteDataUnavailable("DAILY_TRADE_MISSING_DATES")
    ordered_sessions = list(session_dates)
    positions = {day: i for i, day in enumerate(ordered_sessions)}
    if entry_date not in positions:
        raise MinuteDataUnavailable("ENTRY_DATE_NOT_IN_DAILY_CALENDAR")
    entry_idx = positions[entry_date]
    last_idx = entry_idx + policy.max_hold_days
    if last_idx >= len(ordered_sessions):
        raise MinuteDataUnavailable("MINUTE_HORIZON_AFTER_END_DATE")
    horizon = ordered_sessions[entry_idx:last_idx + 1]

    daily_row = daily_stock.get(entry_date)
    if not isinstance(daily_row, Mapping):
        raise MinuteDataUnavailable("ENTRY_DAILY_BAR_MISSING")
    entry_open = _number(daily_row.get("Open", daily_row.get("open")), field="entry_open")
    buy_price = entry_open * (1 + policy.slippage_bps / 10000)
    buy_cost = 1 + policy.fee_bps / 10000
    sell_factor = 1 - policy.slippage_bps / 10000
    sell_cost = 1 - (policy.fee_bps + policy.sell_tax_bps) / 10000

    bars_scanned = 0
    exit_date = exit_time = exit_reason = None
    reference_exit = None
    hold_days = 0
    for day_offset, day in enumerate(horizon):
        raw_bars = minute_bars_by_date.get(day)
        if not raw_bars:
            raise MinuteDataUnavailable(f"MINUTE_SESSION_MISSING_{day}")
        bars = list(raw_bars)
        if any(bar.date != day for bar in bars):
            raise MinuteDataUnavailable("MINUTE_SESSION_DATE_MISMATCH")
        for bar in bars:
            bars_scanned += 1
            outcome = _minute_exit(bar, buy_price, policy)
            if outcome is not None:
                reference_exit, exit_reason = outcome
                exit_date, exit_time = day, bar.time
                hold_days = day_offset
                break
        if exit_reason is not None:
            break
        if day_offset == policy.max_hold_days:
            last_bar = bars[-1]
            reference_exit = last_bar.close
            exit_date, exit_time = day, last_bar.time
            exit_reason = "TIME_EXIT"
            hold_days = day_offset

    if reference_exit is None or exit_reason is None:
        raise MinuteDataUnavailable("MINUTE_EXIT_NOT_RESOLVED")
    sell_price = reference_exit * sell_factor
    net_return = (sell_price * sell_cost / (buy_price * buy_cost) - 1) * 100
    try:
        daily_net = float(daily_trade["net_return_pct"])
    except (KeyError, TypeError, ValueError) as exc:
        raise MinuteDataUnavailable("DAILY_TRADE_RETURN_MISSING") from exc
    if not math.isfinite(daily_net):
        raise MinuteDataUnavailable("INVALID_DAILY_TRADE_RETURN")

    return {
        "signal_date": signal_date,
        "entry_date": entry_date,
        "entry_price": round(buy_price, 3),
        "daily_exit_date": daily_trade.get("exit_date"),
        "daily_exit_reason": daily_trade.get("exit_reason"),
        "daily_net_return_pct": round(daily_net, 4),
        "minute_exit_date": exit_date,
        "minute_exit_time": exit_time,
        "minute_exit_reason": exit_reason,
        "minute_exit_price": round(sell_price, 3),
        "minute_hold_days": hold_days,
        "minute_bars_scanned": bars_scanned,
        "minute_net_return_pct": round(net_return, 4),
        "delta_percentage_points": round(net_return - daily_net, 4),
    }


def summarize_returns(values: Sequence[float]) -> dict[str, Any]:
    """Use the project's required win/loss split and payoff ratio."""
    returns = [float(value) for value in values]
    if not returns:
        return {
            "count": 0, "win_rate_pct": None, "average_win_pct": None,
            "average_loss_pct": None, "payoff_ratio": None, "median_net_pct": None,
            "best_net_pct": None, "worst_net_pct": None,
        }
    wins = [value for value in returns if value > 0]
    losses = [value for value in returns if value <= 0]
    average_win = sum(wins) / len(wins) if wins else None
    average_loss = sum(losses) / len(losses) if losses else None
    payoff = (average_win / abs(average_loss)
              if average_win is not None and average_loss not in (None, 0) else None)
    return {
        "count": len(returns),
        "win_rate_pct": round(100 * len(wins) / len(returns), 2),
        "average_win_pct": round(average_win, 4) if average_win is not None else None,
        "average_loss_pct": round(average_loss, 4) if average_loss is not None else None,
        "payoff_ratio": round(payoff, 4) if payoff is not None else None,
        "median_net_pct": round(median(returns), 4),
        "best_net_pct": round(max(returns), 4),
        "worst_net_pct": round(min(returns), 4),
    }
