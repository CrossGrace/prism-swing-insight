"""Historical Agent citations: incomplete evidence must stay unpublished."""
import json

import pytest

from mi_service.store import connect
from mi_service.tests.test_collect import read, root, run, two_days
from mi_service.tests.test_sections import change

REPORT = "2026-12-16"
FLAGS = ("--day", REPORT, "--late")


def historical():
    return json.loads(json.dumps(two_days()[0]).replace("2025-", "2026-"))


@pytest.mark.parametrize("fields,code", [
    ({"date": None}, "date_missing"),
    ({"date": "private"}, "date_invalid"),
    ({"date": "2026-12-17"}, "date_after_report"),
    ({"last_updated": "private"}, "update_invalid"),
    ({"last_updated": "2026-12-17"}, "update_after_report"),
    ({"published_at": "private"}, "publication_invalid"),
    ({"published_at": "2026-12-16T15:00:00Z"}, "publication_after_cutoff"),
    ({"published_at": "2026-12-14T03:00:00Z"}, "publication_mismatch"),
])
def test_bad_citation_is_local_but_pair_is_blocked(root, fields, code):
    data = historical()
    links = data["responses"]["GLOBAL"]["output"][0]["results"]
    links.append(dict(links[0], id=2, **fields))
    change(data, "GLOBAL", "overnight", {"summary":"", "source_ids":[]})
    change(data, "GLOBAL", "events", {"summary":"not established", "source_ids":[1, 2]})
    out = run(root, data, *FLAGS, ok=False)
    assert out["status"] == "incomplete" and out["requests"] == 10
    assert out["unavailable"] == {"overnight":"missing", "events":code}
    assert out["coverage"] == "partial_sections"
    receipts = read(root, "receipts")["items"]
    assert receipts[1]["reason"] == f"partial_sections:overnight=missing,events={code}"
    assert receipts[1]["attempt"]["http_status"] == 200
    assert "private" not in json.dumps([receipts, out])
    with connect(root) as db:
        assert not db.execute("SELECT 1 FROM records").fetchone()
        assert not db.execute("SELECT 1 FROM daily_attempt_v1 WHERE seq=21 AND payload IS NOT NULL").fetchone()


def test_no_cross_section_replacement(root):
    data = historical()
    links = data["responses"]["GLOBAL"]["output"][0]["results"]
    links.append(dict(links[0], id=2, url="https://example.invalid/news?id=123"))
    for name in ("overnight", "events"):
        change(data, "GLOBAL", name, {"summary":"", "source_ids":[]})
    change(data, "GLOBAL", "domestic", {"summary":"not established", "source_ids":[2]})
    out = run(root, data, *FLAGS, ok=False)
    assert out["coverage"] == "missing_sections"
    assert out["unavailable"] == dict(overnight="missing", events="missing", domestic="citation_query")
    assert not read(root, "history?entity=GLOBAL&kind=summary")["items"]


def test_uncited_result_ignored_and_dated_source_preserved(root):
    data = historical()
    links = data["responses"]["GLOBAL"]["output"][0]["results"]
    links.append(dict(links[0], id=2, last_updated="2026-12-17"))
    links[0].pop("published_at")
    links[0]["last_updated"] = "2026-12-15"
    assert run(root, data, *FLAGS)["reason"] == "late"
    path = "history?entity=GLOBAL&kind=summary"
    assert not read(root, path+"&asOf=2026-12-16T14:59:59Z")["items"]
    row, = read(root, path)["items"]
    assert row["payload"]["phase"] == "late"
    source, = row["payload"]["content"]["items"][0]["sources"]
    assert source["url"] == links[0]["url"] and source["publishedAt"] is None
    assert source["lastUpdated"] == "2026-12-15" and source["date"] == "2026-12-15"


def test_three_historical_days_do_not_publish(root):
    # Synthetic failure modes matching the broad stages, not recovered responses.
    for date, prior, code in (("2026-12-14", "2026-12-11", "date_missing"),
                              ("2026-12-15", "2026-12-14", "citation_query"),
                              ("2026-12-16", "2026-12-15", "update_after_report")):
        data = historical()
        data["sessions"] = [dict(date=date, marketOpen=date+"T09:00:00+09:00",
                                 usSession=prior, usClose=prior+"T21:00:00Z")]
        for response in data["responses"].values():
            if "observations" in response:
                point = response["observations"][0]
                if not point["date"].endswith("-01"):
                    point["date"] = prior
        link = data["responses"]["GLOBAL"]["output"][0]["results"][0]
        link.update(date=prior, published_at=prior+"T03:00:00Z")
        if code == "date_missing":
            del link["date"]
        elif code == "citation_query":
            link["url"] += "?id=1"
            for name in ("overnight", "events"):
                change(data, "GLOBAL", name, {"summary":"", "source_ids":[]})
        else:
            link["last_updated"] = "2026-12-17"
        out = run(root, data, "--day", date, "--late", "--budget", "57", "--max-requests", "30", ok=False)
        assert out["requests"] == 10 and out["failed_target"] == "GLOBAL"
        assert out["coverage"] == "missing_sections" and out["unavailable"]["domestic"] == code
    receipts = read(root, "receipts?limit=100")["items"]
    assert not any(r["target"] == "KR.010060" for r in receipts)
    assert sum(r["status"] == "complete" for r in receipts) == 27
    assert not read(root, "history?kind=summary&entity=GLOBAL")["items"]


def test_historical_request_cutoff_and_late_pair(root):
    from mi_service.providers import Job
    from mi_service.research import build_request
    from mi_service.store import instant

    received = instant("2026-12-17T11:37:00+09:00")
    _, _, _, body = build_request(Job("agent", "GLOBAL", REPORT), "unused",
                                  ([dict(capturedAt=received, value="later_vintage")], received))
    assert "later_vintage" not in body["input"]
    assert "2026-12-16T14:59:59.999999+00:00" in body["input"]
    assert run(root, historical(), *FLAGS)["reason"] == "late"
    assert run(root, historical(), *FLAGS)["requests"] == 0
    for kind, entity in (("stock", "KR.010060"), ("market", "GLOBAL")):
        path = f"history?kind={kind}&entity={entity}"
        assert not read(root, path+"&asOf=2026-12-16T14:59:59Z")["items"]
        row, = read(root, path)["items"]
        assert row["payload"]["phase"] == "late" and row["day"] == REPORT
        assert row["captured"] == row["available"] == received
