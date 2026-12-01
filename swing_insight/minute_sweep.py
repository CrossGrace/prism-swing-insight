"""Chronological comparisons of minute entry policies on one set of quotes."""
from __future__ import annotations

from dataclasses import asdict, replace
from itertools import product
from statistics import median
from typing import Sequence

from swing_insight.minute_simulator import MinuteBar, replay_minutes
from swing_insight.simulator import ReplayPolicy


def minute_policy_settings(policy: ReplayPolicy) -> dict:
    settings = asdict(policy)
    settings["three_minute_dip_pct"] = settings.pop("three_day_dip_pct")
    return settings


def entry_candidates(
    baseline: ReplayPolicy, dips: Sequence[float], rsi_ceilings: Sequence[float],
) -> list[ReplayPolicy]:
    dips = list(dict.fromkeys(dips))
    rsi_ceilings = list(dict.fromkeys(rsi_ceilings))
    if not 1 <= len(dips) * len(rsi_ceilings) <= 64:
        raise ValueError("MINUTE_SWEEP_REQUIRES_1_TO_64_GRID_COMBINATIONS")
    return list(dict.fromkeys([
        baseline,
        *(replace(baseline, three_day_dip_pct=dip, rsi_ceiling=rsi)
          for dip, rsi in product(dips, rsi_ceilings)),
    ]))


def _metrics(
    sessions: Sequence[Sequence[MinuteBar]], policy: ReplayPolicy, hold_minutes: int | None = None,
) -> dict:
    replay = replay_minutes(sessions, policy, max_hold_minutes=hold_minutes)
    trades = replay["trades"]
    equity = 1.0
    peak = equity
    max_drawdown = 0.0
    for trade in trades:
        equity *= 1 + trade["net_return_pct"] / 100
        peak = max(peak, equity)
        max_drawdown = max(max_drawdown, (1 - equity / peak) * 100)
    settings = minute_policy_settings(policy)
    if hold_minutes is not None:
        settings.update(max_hold_days=0, max_hold_minutes=hold_minutes)
    durations = [trade["holding_minutes"] for trade in trades if trade["holding_minutes"] is not None]
    return {
        "policy": settings,
        "entry_attempts": replay["signals"],
        "completed_trades": len(trades),
        "traded_sessions": len({trade["entry_date"] for trade in trades}),
        "median_intraday_holding_minutes": median(durations) if durations else None,
        "max_intraday_holding_minutes": max(durations) if durations else None,
        "unclosed_position": replay["open_position"] is not None,
        "compounded_closed_net_pct": (equity - 1) * 100,
        "closed_equity_max_drawdown_pct": max_drawdown,
        **{name: value for name, value in replay["minute_execution_metrics"].items()
           if name != "count"},
    }


def compare_entry_policies(
    sessions: Sequence[Sequence[MinuteBar]], candidates: Sequence[ReplayPolicy],
    *, validation_index: int, min_trades: int, hold_grid: Sequence[int] = (),
) -> dict:
    """Select in the first partition and evaluate only the baseline and selection later."""
    if not 0 < validation_index < len(sessions):
        raise ValueError("MINUTE_SWEEP_REQUIRES_SEARCH_AND_VALIDATION_SESSIONS")
    if min_trades < 1:
        raise ValueError("MINUTE_SWEEP_MIN_TRADES_MUST_BE_POSITIVE")
    search, validation = sessions[:validation_index], sessions[validation_index:]
    baseline, *alternatives = candidates
    baseline_search = _metrics(search, baseline)
    if hold_grid:
        compared = [((policy, minutes), _metrics(search, policy, minutes))
                    for policy, minutes in product(candidates, hold_grid)]
        compared.sort(key=lambda entry: (-entry[1]["traded_sessions"], -entry[1]["completed_trades"],
                                         -entry[1]["compounded_closed_net_pct"]))
        selected = next((
            candidate for candidate in compared
            if candidate[1]["completed_trades"] >= min_trades
            and (candidate[1]["traded_sessions"], candidate[1]["completed_trades"])
            > (baseline_search["traded_sessions"], baseline_search["completed_trades"])
        ), None)
    else:
        compared = [((policy, None), _metrics(search, policy)) for policy in alternatives]
        compared.sort(key=lambda entry: (-entry[1]["completed_trades"],
                                         -entry[1]["compounded_closed_net_pct"],
                                         entry[1]["closed_equity_max_drawdown_pct"]))
        selected = next((
            candidate for candidate in compared
            if candidate[1]["completed_trades"] >= min_trades
            and candidate[1]["completed_trades"] > baseline_search["completed_trades"]
            and candidate[1]["compounded_closed_net_pct"] > max(0, baseline_search["compounded_closed_net_pct"])
        ), None)
    return {
        "selection_objective": "TRADED_SESSIONS" if hold_grid else "TRADES_WITH_POSITIVE_NET",
        "policies_tested_in_search": 1 + len(compared),
        "selection_status": "RESEARCH_CANDIDATE" if selected else "NO_ELIGIBLE_CANDIDATE",
        "min_search_completed_trades": min_trades,
        "search": {
            "first_session": search[0][0].date,
            "last_session": search[-1][0].date,
            "sessions": len(search),
            "baseline": baseline_search,
            "alternatives": [result for _, result in compared],
            "selected": selected[1] if selected else None,
        },
        "validation": {
            "first_session": validation[0][0].date,
            "last_session": validation[-1][0].date,
            "sessions": len(validation),
            "baseline": _metrics(validation, baseline),
            "selected": _metrics(validation, *selected[0]) if selected else None,
        },
    }
