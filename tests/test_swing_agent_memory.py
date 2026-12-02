"""Memory retrieval uses completed evidence known before the decision."""

from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from swing_insight.agent_memory import SwingMemory

ITEM = {
    "id": "one", "ticker": "010060", "pattern": "breakout", "regime": "TREND", "entry_strategy": "donchianBreakout",
    "relative_volume": 2.1, "vwap_distance_pct": 1.7, "outcome": "LOSS", "lesson": "검토 기록", "sample_count": 3,
    "completed_at": "2026-11-05T13:30:00+09:00", "reviewed_at": "2026-11-05T17:00:00+09:00",
    "expires_at": "2026-11-15T17:00:00+09:00", "decision_id": "decision-1",
}


class SwingMemoryTests(TestCase):
    def test_known_before_cutoff_and_not_expired(self):
        with TemporaryDirectory() as directory:
            store = SwingMemory(Path(directory) / "memory.sqlite")
            store.register(ITEM)
            store.register(ITEM)
            find = lambda cutoff: store.similar(as_of=cutoff, regime="TREND", strategy="donchianBreakout")
            self.assertEqual(find("2026-11-05T08:00:00+00:00"), [])
            self.assertEqual([item["id"] for item in find("2026-11-05T08:01:00+00:00")], ["one"])
            self.assertEqual(find("2026-11-15T18:00:00+09:00"), [])
            with self.assertRaisesRegex(ValueError, "bound to different evidence"):
                store.register({**ITEM, "outcome": "WIN"})

    def test_memory_of_wrong_regime_is_excluded(self):
        with TemporaryDirectory() as directory:
            store = SwingMemory(Path(directory) / "memory.sqlite")
            store.register(ITEM)
            self.assertEqual(store.similar(
                as_of="2026-11-06T08:30:00+09:00", regime="RISK_OFF", strategy="donchianBreakout",
            ), [])
