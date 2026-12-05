import asyncio
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from swing_insight.agent_shadow import KST, ShadowLog
from swing_insight.agent_v3 import observe, pack


def snapshot(now):
    at = now.isoformat(timespec="milliseconds")
    return {
        "asOf": at, "ticker": "010060", "role": "market", "trigger": "SESSION_OPEN",
        "eventId": "morning-review", "regime": "CRISIS", "marketBasis": "PRIOR_CLOSE",
        "cause": "MARKET_SELL_OFF", "memories": [],
        "evidence": {"KOSPI_DAILY": {"id": "day-index", "availableAt": at, "value": -4}},
    }


def test_v3_capture_caches_paid_event_and_returns_recorded_cost(tmp_path):
    calls = []

    async def create(**params):
        calls.append(params)
        return SimpleNamespace(
            status="completed", output_text='{"action":"PAUSE","evidenceIds":["day-index"]}',
            usage=SimpleNamespace(input_tokens=1000, output_tokens=1000,
                                  input_tokens_details=SimpleNamespace(cached_tokens=0)),
        )

    client = SimpleNamespace(responses=SimpleNamespace(create=create))
    now = datetime.now(KST) - timedelta(seconds=1)
    log = ShadowLog(tmp_path / "v3.sqlite")

    async def run():
        entry = await observe(snapshot(now), client, log, (1, 1, 1, 1300))
        duplicate = await observe(snapshot(now), client, log, (1, 1, 1, 1300))
        return entry, duplicate

    entry, duplicate = asyncio.run(run())
    assert entry == duplicate
    assert entry["status"] == "OBSERVED"
    assert entry["apiCostKrw"] == 2.6
    assert len(calls) == 1
    assert calls[0]["store"] is False


def test_v3_capture_never_calls_a_stale_or_future_snapshot():
    now = datetime.now(KST)
    with pytest.raises(ValueError, match="INVALID_OR_STALE_EVENT"):
        pack(snapshot(now - timedelta(minutes=2)), now)
    provided = snapshot(now - timedelta(seconds=1))
    provided["evidence"]["KOSPI_DAILY"]["availableAt"] = (now + timedelta(seconds=1)).isoformat()
    with pytest.raises(ValueError, match="INVALID_EVIDENCE_TIME"):
        pack(provided, now)


def test_v3_reports_output_budget_and_auth_failures_separately():
    from swing_insight import luna_v3

    async def incomplete(**kwargs):
        assert kwargs["reasoning"] == {"effort": "max"}
        assert kwargs["max_output_tokens"] == luna_v3.OUTPUT_TOKENS
        return SimpleNamespace(status="incomplete", incomplete_details=SimpleNamespace(reason="max_output_tokens"))

    class Unauthorized(Exception):
        status_code = 401

    async def unauthorized(**kwargs):
        raise Unauthorized("Do not log upstream messages.")

    for handler, failure in [(incomplete, "OUTPUT_TOKEN_LIMIT"), (unauthorized, "HTTP_401")]:
        client = SimpleNamespace(responses=SimpleNamespace(create=handler))
        result = asyncio.run(luna_v3.request(client, {}, set(), ["KEEP"], "fixture", timeout=1))
        assert result["status"] == "ERROR"
        assert result["failure"] == failure
        assert "action" not in result
