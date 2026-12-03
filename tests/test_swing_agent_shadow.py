"""Offline tests for the OCI shadow observer."""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from datetime import date, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from swing_insight.agent_shadow import MODEL, ShadowLog, export_macro_observations, observe


SNAPSHOT = {
    "role": "ENTRY", "ticker": "010060", "snapshot_id": "research-fixture",
    "as_of": "2026-11-05T09:15:00+09:00", "strategy_ids": ["dipReversal"],
    "minute_bars": [
        {"id": "observed-bar", "complete": True, "available_at": "2026-11-05T09:15:00+09:00"},
        {"id": "future-bar", "complete": True, "available_at": "2026-11-05T09:16:00+09:00"},
    ],
}


class MockResponses:
    def __init__(self, *, evidence_id="observed-bar", wait=0.0):
        self.calls = []
        self.evidence_id = evidence_id
        self.wait = wait

    async def create(self, **kwargs):
        self.calls.append(kwargs)
        await asyncio.sleep(self.wait)
        return SimpleNamespace(status="completed", output_text=json.dumps({
            **{field: SNAPSHOT[field] for field in ("role", "ticker", "snapshot_id", "as_of")},
            "version": 1, "decision": "VETO", "strategy_id": "dipReversal", "score": 40,
            "allocation_delta_pct_points": 0, "reason_codes": ["UNCONFIRMED"],
            "evidence_ids": [self.evidence_id], "next_review_at": None, "summary": "관찰 기록",
        }), usage=SimpleNamespace(input_tokens=100, output_tokens=30,
                                 input_tokens_details=SimpleNamespace(cached_tokens=20),
                                 output_tokens_details=SimpleNamespace(reasoning_tokens=15)))


class ShadowRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "shadow.sqlite"
        self.log = ShadowLog(self.path)

    async def test_filter_future_evidence_and_reuse_persisted_decision(self):
        responses = MockResponses()
        client = SimpleNamespace(responses=responses)
        result = await observe(SNAPSHOT, client=client, log=self.log)
        self.assertEqual(result["status"], "OBSERVED")
        self.assertEqual(await observe(SNAPSHOT, client=client, log=ShadowLog(self.path)), result)
        self.assertEqual(len(responses.calls), 1)
        request, = responses.calls
        self.assertEqual(request["model"], MODEL)
        self.assertEqual(request["reasoning"], {"effort": "max"})
        self.assertNotIn("tools", request)
        self.assertFalse(request["store"])
        self.assertEqual([row["id"] for row in json.loads(request["input"])["minute_bars"]], ["observed-bar"])

    async def test_reject_fabricated_evidence_and_enforce_persistent_cap(self):
        responses = MockResponses(evidence_id="future-bar")
        client = SimpleNamespace(responses=responses)
        with patch("swing_insight.agent_shadow.MAX_CALLS_PER_DAY", 1):
            self.assertEqual((await observe(SNAPSHOT, client=client, log=self.log))["status"], "INVALID_RESPONSE")
            self.assertEqual((await observe(
                {**SNAPSHOT, "snapshot_id": "next"}, client=client, log=ShadowLog(self.path),
            ))["status"], "DAILY_LIMIT")
        self.assertEqual(len(responses.calls), 1)

    async def test_timeout_does_not_issue_another_paid_call(self):
        responses = MockResponses(wait=1)
        client = SimpleNamespace(responses=responses)
        self.assertEqual((await observe(SNAPSHOT, client=client, log=self.log, timeout=0.005))["status"], "TIMEOUT")
        self.assertEqual((await observe(SNAPSHOT, client=client, log=self.log, timeout=0.005))["status"], "TIMEOUT")
        self.assertEqual(len(responses.calls), 1)

    async def test_concurrent_claim_only_calls_once_and_reports_cost_and_timing(self):
        responses = MockResponses(wait=0.005)
        client = SimpleNamespace(responses=responses)
        rates = (1.0, 0.25, 2.0)
        first = asyncio.create_task(observe(SNAPSHOT, client=client, log=self.log, usd_per_million=rates))
        await asyncio.sleep(0)
        second = await observe(SNAPSHOT, client=client, log=ShadowLog(self.path))
        self.assertEqual(second["status"], "PENDING")
        result = await first
        self.assertEqual(result["estimated_cost_usd"], 0.000145)
        self.assertEqual(result["usage"]["reasoning_tokens"], 15)
        self.assertGreater(datetime.fromisoformat(result["completed_at"]),
                           datetime.fromisoformat(result["snapshot_as_of"]))
        recovered = await observe(SNAPSHOT, client=client, log=self.log)
        self.assertNotIn("estimated_cost_usd", recovered)
        self.assertEqual(len(responses.calls), 1)

    async def test_macro_rejects_stock_only_evidence_and_exports_point_in_time_sources(self):
        snapshot = {
            **SNAPSHOT, "role": "MACRO", "strategy_ids": [], "target_session": "2026-11-05",
            "macro_evidence": [
                {"id": "rates", "complete": True, "available_at": SNAPSHOT["as_of"], "kind": "RATE_DECISION",
                 "source": "rate statement fixture", "summary": "unexpected rate change"},
                {"id": "future", "complete": True, "available_at": "2026-11-05T09:16:00+09:00"},
            ],
        }

        class MacroResponses:
            async def create(self, **kwargs):
                packed = json.loads(kwargs["input"])
                assert [row["id"] for row in packed["macro_evidence"]] == ["rates"]
                assert kwargs["text"]["format"]["schema"]["properties"]["role"]["enum"] == ["MACRO"]
                opinion = {
                    "version": 1, **{key: packed[key] for key in ("role", "ticker", "snapshot_id", "as_of")},
                    "decision": "WAIT", "strategy_id": None, "score": 55, "allocation_delta_pct_points": -3,
                    "reason_codes": ["RATE_SHOCK"], "evidence_ids": [self.evidence_id],
                    "next_review_at": "2099-11-05T10:30:00+09:00", "summary": "macro test",
                }
                return SimpleNamespace(status="completed", output_text=json.dumps(opinion))

        responses = MacroResponses()
        responses.evidence_id = "observed-bar"
        client = SimpleNamespace(responses=responses)
        self.assertEqual((await observe(snapshot, client=client, log=self.log))["status"], "INVALID_RESPONSE")
        responses.evidence_id = "rates"
        result = await observe({**snapshot, "snapshot_id": "rates"}, client=client, log=self.log)
        self.assertEqual(result["status"], "OBSERVED")
        self.assertEqual(result["target_session"], "2026-11-05")
        self.assertEqual(result["macro_evidence"][0]["id"], "rates")
        self.assertNotIn("summary", result["macro_evidence"][0])

        self.assertEqual(export_macro_observations(self.path, date(2026, 11, 5), date(2026, 11, 5)), [result])
        self.assertEqual(export_macro_observations(self.path, date(2026, 11, 6), date(2026, 11, 6)), [])
        with self.assertRaisesRegex(ValueError, "INVALID_SESSION_RANGE"):
            export_macro_observations(self.path, date(2026, 11, 6), date(2026, 11, 5))
