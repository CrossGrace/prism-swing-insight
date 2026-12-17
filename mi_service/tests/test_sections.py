"""Offline public collect CLI and read-only handler, no provider access."""
import json

import pytest

from mi_service.tests.test_collect import DAY, read, root, run, sample


def change(data, target, name, replacement):
    part = data["responses"][target]["output"][1]["content"][0]
    obj = json.loads(part["text"])
    obj[name] = replacement
    part["text"] = json.dumps(obj)


@pytest.mark.parametrize("target,name,total", [("GLOBAL", "events", 10), ("KR.010060", "policy", 11)])
def test_missing_is_not_a_report(root, target, name, total):
    data = sample()
    change(data, target, name, dict(summary="", source_ids=[]))
    out = run(root, data, ok=False)
    assert out["status"] == "incomplete" and out["requests"] == total
    assert out["reason"] == "partial_sections" and out["unavailable"] == {name: "missing"}
    receipts = read(root, "receipts?limit=100")["items"]
    assert receipts[1]["target"] == target and receipts[1]["status"] == "missing"
    assert receipts[1]["reason"] == "partial_sections:" + name + "=missing"
    assert receipts[1]["attempt"]["http_status"] == 200
    view = read(root, "today?entity=KR.010060&asOf=2025-12-17T00:00:01Z")
    assert not view["current"] and {i["target"] for i in view["issues"]} == {target, "pair"}
    assert not read(root, "chart?entity=FRED.DGS10")["items"]
    assert run(root, sample(), ok=False)["requests"] == 0
    assert run(root, sample(), "--retry", "--budget", "50")["requests"] == 12-total
    assert run(root, sample())["requests"] == 0


def test_no_coverage(root):
    data = sample()
    for name in ("overnight", "events", "domestic"):
        change(data, "GLOBAL", name, dict(summary="", source_ids=[]))
    out = run(root, data, ok=False)
    assert out["reason"] == "missing_sections" and len(out["unavailable"]) == 3
    assert not read(root, "history?kind=market&entity=GLOBAL")["items"]


@pytest.mark.parametrize("bad", [
    dict(summary="uncited", source_ids=[]), dict(summary="", source_ids=[1]),
    dict(summary="", source_ids=[], unexpected=True), dict(summary=" ", source_ids=[]),
    dict(summary="unsupported", source_ids=[True]), dict(summary="private-content", source_ids=[999]),
])
def test_malformed_is_not_missing(root, bad):
    data = sample()
    change(data, "GLOBAL", "overnight", dict(summary="", source_ids=[]))
    change(data, "GLOBAL", "events", bad)
    out = run(root, data, ok=False)
    assert out["reason"] == "invalid_response" and "unavailable" not in out
    assert "private-content" not in json.dumps([out, read(root, "receipts")])


@pytest.mark.parametrize("field,code", [("date","date_only"), ("last_updated","update_only")])
def test_ambiguous_source_with_valid_other_source(root, field, code):
    data = sample("2025-12-18T08:00:00+09:00")
    links = data["responses"]["GLOBAL"]["output"][0]["results"]
    other = dict(links[0], id=2)
    other.pop("published_at")
    other[field] = DAY
    links.append(other)
    change(data, "GLOBAL", "events", dict(summary="not verified", source_ids=[1, 2]))
    out = run(root, data, "--day", DAY, "--late", ok=False)
    assert out["unavailable"] == {"events":code} and out["coverage"] == "partial_sections"
    assert out["reason"] == "invalid_response"
    assert read(root, "receipts")["items"][1]["reason"] == "partial_sections:events=" + code
    assert not read(root, "history?kind=summary&entity=GLOBAL")["items"]


def test_date_only_proven_before_cutoff_is_not_a_timestamp(root):
    data = sample()
    link = data["responses"]["GLOBAL"]["output"][0]["results"][0]
    link.pop("published_at")
    link["last_updated"] = link["date"]
    assert run(root, data)["status"] == "complete"
    body = read(root, "history?kind=summary&entity=GLOBAL")["items"][0]["payload"]
    source = body["content"]["items"][0]["sources"][0]
    assert source["publishedAt"] is None and source["date"] == link["date"]


def test_historical_precise_vs_date_only(root):
    from mi_service.store import connect
    data = sample("2025-12-18T08:00:00+09:00")
    source = data["responses"]["GLOBAL"]["output"][0]["results"][0]
    source.update(date=DAY, published_at=DAY+"T14:59:59Z", last_updated=DAY)
    args = ("--day", DAY, "--late")
    out = run(root, data, *args, ok=False)
    assert out["coverage"] == "missing_sections" and out["failed_target"] == "GLOBAL"
    with connect(root) as db:
        assert not db.execute("SELECT 1 FROM records").fetchone()
        assert not db.execute("SELECT 1 FROM daily_attempt_v1 WHERE seq=21 AND payload IS NOT NULL").fetchone()
    source.pop("last_updated")
    out = run(root, data, *args, "--retry", "--budget", "50")
    assert out["requests"] == 2 and out["reason"] == "late"
    path = "history?entity=GLOBAL&kind=summary"
    assert not read(root, path + "&asOf=2025-12-17T14:59:59Z")["items"]
    row = read(root, path)["items"][0]
    assert row["payload"]["phase"] == "late"
    assert row["payload"]["content"]["items"][0]["sources"][0]["publishedAt"] == DAY+"T14:59:59.000000+00:00"


def test_real_cli_incomplete_sections(root):
    from mi_service.tests.test_service import service, http
    data = sample()
    change(data, "GLOBAL", "events", dict(summary="", source_ids=[]))
    with service(root) as port:
        run(root, data, ok=False)
        status, response = http(port, "receipts")
        assert status == 200 and response["items"][0]["status"] == "incomplete"
        assert response["items"][1]["reason"] == "partial_sections:events=missing"
        assert http(port, "history?kind=summary&entity=GLOBAL")[1]["items"] == []
        assert http(port, "receipts", method="POST")[0] == 405


@pytest.mark.parametrize("name", ["sector", "policy"])
def test_company_cannot_replace_sector_or_policy(root, name):
    data = sample()
    change(data, "KR.010060", name, dict(summary="", source_ids=[]))
    out = run(root, data, ok=False)
    assert out["unavailable"] == {name: "missing"}
    assert out["status"] == "incomplete" and out["failed_target"] == "KR.010060"
    assert not read(root, "history?entity=GLOBAL&kind=market")["items"]
    assert not read(root, "history?entity=KR.010060&kind=stock")["items"]
