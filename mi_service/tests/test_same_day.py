"""Date-only Agent metadata is evidence of retrieval, never a publication clock."""
import json

from mi_service.store import connect
from mi_service.tests.test_collect import read, root, run, sample
from mi_service.tests.test_sections import change

DAY = "2026-12-17"
AT = DAY + "T16:47:13+09:00"
FLAGS = ("--late", "--day", DAY, "--summary-units", "5")


def case():
    data = json.loads(json.dumps(sample()).replace("2025-", "2026-"))
    data["at"] = AT
    links = data["responses"]["GLOBAL"]["output"][0]["results"]
    links[0].pop("published_at")
    links[0]["last_updated"] = DAY
    links.append(dict(links[0], id=2, date=None))
    change(data, "GLOBAL", "events", dict(summary="fixture", source_ids=[2]))
    change(data, "GLOBAL", "domestic", dict(summary="fixture", source_ids=[2]))
    return data


def test_dec17_partial_cli(root):
    data = case()
    links = data["responses"]["GLOBAL"]["output"][0]["results"]
    links.append(dict(links[0], id=3, last_updated="2026-12-15"))
    change(data, "GLOBAL", "domestic", dict(summary="fixture", source_ids=[3]))
    out = run(root, data, *FLAGS, ok=False)
    assert out["unavailable"] == dict(events="date_missing", overnight="update_only")
    assert out["status"] == "incomplete" and "summary" not in out
    row = read(root, "receipts")["items"][1]
    assert row["status"] == "partial" and row["target"] == "GLOBAL"
    display = row["attempt"]["display"]
    assert display["captured"] == row["attempt"]["received_at"] == "2026-12-17T07:47:13.000000+00:00"
    assert display["available"] == row["at"] and display["origin"] == "fixture"
    assert not display["pit"] and not display["decisionEligible"]
    events, = display["sources"]["events"]
    assert events["date"] is events["publishedAt"] is None and events["lastUpdated"] == DAY
    assert display["sources"]["overnight"][0]["publishedAt"] is None
    assert not read(root, "receipts?asOf=2026-12-17T07:47:12Z")["items"]
    assert not read(root, "ai-summaries")["items"]
    with connect(root) as db:
        assert not db.execute("SELECT 1 FROM records").fetchone()
    assert run(root, data, *FLAGS, ok=False)["requests"] == 0


def test_no_day_anchor_or_future(root):
    data = case()
    links = data["responses"]["GLOBAL"]["output"][0]["results"]
    links[0].update(date=DAY, published_at=DAY+"T08:00:00Z")
    links[1].pop("last_updated")
    links.append(dict(links[1], id=3, last_updated="2026-12-18"))
    change(data, "GLOBAL", "domestic", dict(summary="fixture", source_ids=[3]))
    assert run(root, data, *FLAGS, ok=False)["status"] == "incomplete"
    row = read(root, "receipts")["items"][1]
    assert row["status"] == "missing" and "display" not in row["attempt"]


def test_preopen_then_historical_remain_strict(root):
    data = case()
    for at in (DAY+"T08:51:00+09:00", "2026-12-18T08:51:00+09:00"):
        data["at"] = at
        out = run(root, data, *FLAGS, "--retry", ok=False)
        assert out["status"] == "incomplete" and out["unavailable"]["overnight"] == "update_only"
        with connect(root) as db:
            assert not db.execute("""SELECT 1 FROM receipts JOIN daily_attempt_v1 USING(seq)
                WHERE target='GLOBAL' AND payload IS NOT NULL""").fetchone()
