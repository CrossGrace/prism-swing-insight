import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from swing_insight.agent_shadow import ShadowLog
from swing_insight.agent_v3_archive import archive_opinion


def test_archive_opinion_keeps_real_and_assumed_completion_separate(tmp_path):
    cutoff = datetime.now(timezone.utc) - timedelta(days=2)
    as_of = cutoff.isoformat(timespec="milliseconds")
    snapshot = {"asOf": as_of, "ticker": "010060", "role": "market", "trigger": "SESSION_OPEN",
                "eventId": "archive", "regime": "BEAR", "marketBasis": "PRIOR_CLOSE",
                "cause": "fixture", "memories": [],
                "evidence": {"KOSPI_DAILY": {"id": "index", "availableAt": as_of, "value": -4}}}

    async def create(**kwargs):
        assert kwargs["store"] is False
        assert "retrospective" in kwargs["instructions"]
        return SimpleNamespace(status="completed", output_text='{"action":"PAUSE","evidenceIds":["index"]}')

    client = SimpleNamespace(responses=SimpleNamespace(create=create))
    record = asyncio.run(archive_opinion(snapshot, client, ShadowLog(tmp_path / "replay.sqlite")))
    assert record["archiveReplay"] is True
    assert record["status"] == "OBSERVED"
    assert record["sourceArm"] == "S06"
    assert datetime.fromisoformat(record["responseReceivedAt"]) - datetime.fromisoformat(record["completedAt"]) > timedelta(days=1)


def test_kis_index_capture_uses_only_completed_current_session_data():
    from swing_insight.kis_index_v3 import normalize

    received = datetime.fromisoformat("2026-12-04T09:03:15+09:00")
    payload = {"rt_cd": "0", "output1": {"prdy_nmix": "2500.00"},
               "output2": [{"stck_bsop_date": "20261204", "stck_cntg_hour": "090300", "bstp_nmix_prpr": "2700"},
                           {"stck_bsop_date": "20261204", "stck_cntg_hour": "090200", "bstp_nmix_prpr": "2525"},
                           {"stck_bsop_date": "20261203", "stck_cntg_hour": "150000", "bstp_nmix_prpr": "2900"}]}
    row = normalize(payload, "KOSPI", received)
    assert row["observedAt"] == "2026-12-04T09:03:00+09:00"
    assert row["availableAt"] == "2026-12-04T09:03:15.000+09:00"
    assert round(row["value"], 6) == 1
