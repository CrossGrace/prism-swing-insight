"""As-of PRISM Market Pulse observations for the OCI shadow workflow."""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from cores.market_pulse import DailyBar, MarketPulse
from swing_insight.market import MarketDataUnavailable, normalized_bars


@dataclass(frozen=True)
class RegimeState:
    active: str = "UNKNOWN"
    candidate: str = "UNKNOWN"
    confirmations: int = 0
    evaluated_at: str | None = None
    changed_at: str | None = None


def _timestamp(value: str) -> datetime:
    parsed = datetime.fromisoformat(value)
    if parsed.utcoffset() is None:
        raise ValueError("Market evidence requires a timezone offset.")
    return parsed


def index_pulse(rows: list[dict], as_of: str) -> str:
    cutoff = _timestamp(as_of)
    payload: dict[str, Any] = {}
    for row in rows:
        if row.get("complete") is not True:
            continue
        try:
            published = _timestamp(row["available_at"])
            day = row["date"]
            if published > cutoff or day >= cutoff.date().isoformat():
                continue
            if day in payload:
                return "UNKNOWN"
            payload[day] = {"close": row["close"], "volume": row["volume"]}
        except (KeyError, TypeError, ValueError):
            return "UNKNOWN"
    try:
        bars = normalized_bars(payload, as_of=cutoff.date().isoformat())
    except MarketDataUnavailable:
        return "UNKNOWN"
    pulse = MarketPulse()
    for bar in bars:
        pulse.feed(DailyBar(date=bar.date, close=bar.close, volume=bar.volume))
    return pulse.state


def observed_regime(pulse: str, *, intraday_ema_slope: float | None,
                    relative_strength: float | None, relative_volume: float | None) -> str:
    if pulse == "CORRECTION":
        return "RISK_OFF"
    values = (intraday_ema_slope, relative_strength, relative_volume)
    if pulse not in ("UPTREND", "UNDER_PRESSURE") or not all(
        type(value) in (int, float) and math.isfinite(value) for value in values
    ):
        return "UNKNOWN"
    if pulse == "UPTREND" and intraday_ema_slope > 0 and relative_strength > 0 and relative_volume >= 1:
        return "TREND"
    return "CAUTIOUS"


def observe_transition(state: RegimeState, observation: str, as_of: str, *,
                       confirmations: int, cooldown_minutes: int) -> RegimeState:
    if type(confirmations) is not int or confirmations < 1 or type(cooldown_minutes) is not int or cooldown_minutes < 0:
        raise ValueError("Explicit confirmation and cooldown settings are required.")
    if observation not in ("RISK_OFF", "UNKNOWN", "TREND", "CAUTIOUS"):
        raise ValueError("Unrecognized regime observation.")
    current = _timestamp(as_of)
    if state.evaluated_at and current <= _timestamp(state.evaluated_at):
        raise ValueError("Regime observations must be strictly chronological.")
    if observation in ("RISK_OFF", "UNKNOWN"):
        changed_at = as_of if state.active != observation else state.changed_at
        return RegimeState(observation, observation, 0, as_of, changed_at)
    if observation == state.active:
        return RegimeState(state.active, observation, 0, as_of, state.changed_at)
    count = state.confirmations + 1 if observation == state.candidate else 1
    ready = not state.changed_at or (current - _timestamp(state.changed_at)).total_seconds() >= cooldown_minutes * 60
    if ready and count >= confirmations:
        return RegimeState(observation, observation, 0, as_of, as_of)
    return RegimeState(state.active, observation, count, as_of, state.changed_at)


def strategy_candidates(state: RegimeState, registry: dict[str, list[str]], allowed: set[str]) -> list[str]:
    """The caller defines a mapping for the experiment, separate from order state."""
    if state.active in ("RISK_OFF", "UNKNOWN"):
        return []
    return list(dict.fromkeys(strategy for strategy in registry.get(state.active, []) if strategy in allowed))


async def compare_regime(snapshot: dict, *, client: Any, log: Any,
                         usd_per_million: tuple[float, float, float] | None = None) -> dict:
    """Run rule and Agent observations for the same declared cutoff."""
    from swing_insight.agent_shadow import observe

    as_of = snapshot["as_of"]
    pulse = index_pulse(snapshot.get("index_bars", []), as_of)
    features = snapshot.get("regime_features", {})
    available_at = features.get("available_at")
    if not available_at or _timestamp(available_at) > _timestamp(as_of) or features.get("complete") is not True:
        features = {}
    observed = observed_regime(
        pulse, intraday_ema_slope=features.get("intraday_ema_slope"),
        relative_strength=features.get("relative_strength"), relative_volume=features.get("relative_volume"),
    )
    observation = {**snapshot, "role": "REGIME"}
    if pulse != "UNKNOWN":
        pulse_evidence = {"id": f"KOSPI-pulse-{as_of}", "complete": True,
                          "available_at": as_of, "market_pulse": pulse, "index": "KOSPI"}
        observation["daily_bars"] = [*snapshot.get("daily_bars", []), pulse_evidence]
    if features:
        observation["minute_bars"] = [*snapshot.get("minute_bars", []), features]
    return {"as_of": as_of, "market_pulse": pulse, "rule_regime": observed,
            "agent": await observe(observation, client=client, log=log, usd_per_million=usd_per_million)}
