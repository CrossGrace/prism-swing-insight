"""Chronological comparisons of minute entry policies on one set of quotes."""
from __future__ import annotations

from dataclasses import asdict, replace
from itertools import product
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


def _metrics(sessions: Sequence[Sequence[MinuteBar]], policy: ReplayPolicy) -> dict:
    replay = replay_minutes(sessions, policy)
    trades = replay["trades"]
    equity = 1.0
    peak = equity
    max_drawdown = 0.0
    for trade in trades:
        equity *= 1 + trade["net_return_pct"] / 100
        peak = max(peak, equity)
        max_drawdown = max(max_drawdown, (1 - equity / peak) * 100)
    return {
        "policy": minute_policy_settings(policy),
        "entry_attempts": replay["signals"],
        "completed_trades": len(trades),
        "unclosed_position": replay["open_position"] is not None,
        "compounded_closed_net_pct": (equity - 1) * 100,
        "closed_equity_max_drawdown_pct": max_drawdown,
        **{name: value for name, value in replay["minute_execution_metrics"].items()
           if name != "count"},
    }


def compare_entry_policies(
    sessions: Sequence[Sequence[MinuteBar]], candidates: Sequence[ReplayPolicy],
    *, validation_index: int, min_trades: int,
) -> dict:
    """Select in the first partition and evaluate only the baseline and selection later."""
    if not 0 < validation_index < len(sessions):
        raise ValueError("MINUTE_SWEEP_REQUIRES_SEARCH_AND_VALIDATION_SESSIONS")
    if min_trades < 1:
        raise ValueError("MINUTE_SWEEP_MIN_TRADES_MUST_BE_POSITIVE")
    search, validation = sessions[:validation_index], sessions[validation_index:]
    baseline, *alternatives = candidates
    baseline_search = _metrics(search, baseline)
    compared = [(policy, _metrics(search, policy)) for policy in alternatives]
    compared.sort(key=lambda entry: (-entry[1]["completed_trades"],
                                     -entry[1]["compounded_closed_net_pct"],
                                     entry[1]["closed_equity_max_drawdown_pct"]))
    selected = next((
        (policy, result) for policy, result in compared
        if result["completed_trades"] >= min_trades
        and result["completed_trades"] > baseline_search["completed_trades"]
        and result["compounded_closed_net_pct"] > max(0, baseline_search["compounded_closed_net_pct"])
    ), None)
    return {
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
            "selected": _metrics(validation, selected[0]) if selected else None,
        },
    }
