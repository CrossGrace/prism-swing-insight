"""Point-in-time and transition tests of the OCI regime adapter."""

from datetime import date, timedelta
import unittest

from swing_insight.agent_regime import (
    RegimeState, index_pulse, observed_regime, observe_transition, strategy_candidates,
)


class RegimeTests(unittest.TestCase):
    def test_market_pulse_ignores_partial_and_unpublished_rows(self):
        first_day = date(2026, 9, 1)
        rows = []
        for index in range(30):
            day = (first_day + timedelta(days=index)).isoformat()
            rows.append({"date": day, "available_at": f"{day}T16:00:00+09:00",
                         "close": 100 + index, "volume": 10000, "complete": True})
        current = "2026-10-01T10:00:00+09:00"
        base = index_pulse(rows, current)
        self.assertEqual(base, "UPTREND")
        late = {"date": "2026-09-30", "available_at": "2026-10-01T11:00:00+09:00",
                "close": 10, "volume": 20000, "complete": True}
        self.assertEqual(index_pulse(rows + [late], current), base)
        self.assertEqual(index_pulse(rows + [{**late, "available_at": current, "complete": False}], current), base)
        self.assertEqual(index_pulse([], current), "UNKNOWN")

    def test_hysteresis_reduces_churn_and_correction_immediately_clears_candidates(self):
        state = RegimeState()
        options = {"confirmations": 2, "cooldown_minutes": 10}
        at = lambda minute: f"2026-11-05T09:{minute:02}:00+09:00"
        state = observe_transition(state, "TREND", at(1), **options)
        self.assertEqual(state.active, "UNKNOWN")
        state = observe_transition(state, "TREND", at(2), **options)
        self.assertEqual(state.active, "TREND")
        state = observe_transition(state, "CAUTIOUS", at(3), **options)
        state = observe_transition(state, "CAUTIOUS", at(4), **options)
        self.assertEqual(state.active, "TREND")
        self.assertEqual(strategy_candidates(state, {"TREND": ["donchianBreakout", "unsupported"]},
                                             {"donchianBreakout"}), ["donchianBreakout"])
        correction = observed_regime("CORRECTION", intraday_ema_slope=None, relative_strength=None, relative_volume=None)
        state = observe_transition(state, correction, at(5), **options)
        self.assertEqual(strategy_candidates(state, {"RISK_OFF": ["donchianBreakout"]}, {"donchianBreakout"}), [])
        self.assertEqual(state.active, "RISK_OFF")
        with self.assertRaisesRegex(ValueError, "chronological"):
            observe_transition(state, "TREND", at(4), **options)
