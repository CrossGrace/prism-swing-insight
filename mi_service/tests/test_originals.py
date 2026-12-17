"""Synthetic transport, public URL/time examples. No external calls."""
import json

from mi_service.providers import Job
from mi_service.research import build_request, reviewed_originals
from mi_service.store import instant
from mi_service.tests.test_collect import read, root, run, sample
from mi_service.tests.test_sections import change

DAY = "2026-12-17"
US = "2026-12-16"
AT = instant(DAY+"T17:13:39+09:00")
NASDAQ = "https://www.nasdaq.com/articles/us-stocks-show-strong-move-upside-following-recent-weakness"
BLS = "https://www.bls.gov/news.release/archives/ecec_12162026.htm"
FED = "https://www.federalreserve.gov/releases/g17/20261216/g17.pdf"
FLAGS = ("--day", DAY, "--late", "--retry", "--global-original", NASDAQ, US+"T21:17:00Z",
         "--global-original", BLS, US+"T15:00:00Z", "--global-original", FED, US+"T14:15:00Z")


def inputs(root):
    data = json.loads(json.dumps(sample()).replace("2025-", "2026-"))
    data["at"] = DAY+"T14:59:47+09:00"
    body = data["responses"]["GLOBAL"]
    links = body["output"][0]["results"]
    for ident, key, url, time in [(2, "overnight", NASDAQ, "21:17"), (3, "events", BLS, "15:00"),
                                  (4, "events", FED, "14:15")]:
        links.append(dict(id=ident, title="fixture", url=url, date=US, last_updated=DAY,
                          published_at=US+"T"+time+":00Z"))
        change(data, "GLOBAL", key, dict(summary="fixture", source_ids=[2] if ident == 2 else [3, 4]))
    failed = run(root, data, "--late", ok=False)
    assert failed["unavailable"] == {"overnight": "update_only", "events": "update_only"}
    data["at"] = AT
    for link in links[1:]:
        link.pop("last_updated")
    return data, links


def test_originals_cli_cached_fred_and_readback(root):
    data, _ = inputs(root)
    out = run(root, data, *FLAGS, "--budget", "55")
    assert out["requests"] == 2 and out["reason"] == "late"
    path = "history?entity=GLOBAL&kind=summary"
    assert not read(root, path+"&asOf=2026-12-16T23:50:00Z")["items"]
    row, = read(root, path)["items"]
    assert row["captured"] == row["available"] == AT
    overnight, events, domestic = row["payload"]["content"]["items"]
    assert overnight["sources"][0]["publishedAt"] == instant(US+"T21:17:00Z")
    assert [s["url"] for s in events["sources"]] == [BLS, FED]
    assert all(s["usSession"] == US for s in events["sources"])
    assert domestic["id"] == "domestic"
    stock, = read(root, "history?entity=KR.010060&kind=stock")["items"]
    assert [s["id"] for s in stock["payload"]["sections"]] == ["company", "markets", "sector", "policy"]
    fred, = read(root, "history?entity=FRED.NASDAQCOM&kind=series")["items"]
    assert fred["day"] == US and fred["captured"] == instant(DAY+"T14:59:47+09:00")
    assert fred["available"] == AT
    assert run(root, data, *FLAGS)["requests"] == 0


def test_originals_last_request_is_not_report(root):
    data, links = inputs(root)
    links[2].pop("published_at")
    session = data["sessions"][0]
    refs = reviewed_originals(list(zip(FLAGS[5::3], FLAGS[6::3])), session)
    _, url, _, request = build_request(Job("agent", "GLOBAL", DAY), "unused", ([], AT, refs))
    assert url == "https://api.perplexity.ai/v1/agent" and request["store"] is False
    assert request["tools"] == [dict(type="web_search", filters={
        "search_before_date_filter": "12/17/2026", "last_updated_before_filter": "12/17/2026"})]
    assert all(u in request["input"] for u in (NASDAQ, BLS, FED))
    assert "T15:00:00" not in request["input"]
    out = run(root, data, *FLAGS, "--budget", "29", "--max-requests", "11", ok=False)
    assert out["requests"] == 1 and out["reason"] == "daily_limit"
    receipt = read(root, "receipts")["items"][1]
    assert receipt["target"] == "GLOBAL" and receipt["reason"] == "accepted_originals"
    view = receipt["attempt"]["display"]
    source = view["sources"]["events"][0]
    assert source["publishedAt"] is None and source["reviewedReleaseAt"] == instant(US+"T15:00:00Z")
    assert not view["decisionEligible"] and not view["pit"] and view["available"] == AT
    assert not read(root, "history?entity=GLOBAL&kind=summary")["items"]
    assert not read(root, "history?entity=KR.010060&kind=stock")["items"]
    assert not read(root, "ai-summaries")["items"]


def test_originals_mismatch_and_ambiguous_update(root):
    data, links = inputs(root)
    links[1]["last_updated"] = DAY
    links[2]["url"] = BLS.replace("www.bls.gov", "www.bls.gov.example.invalid")
    links[3]["published_at"] = US+"T14:16:00Z"
    out = run(root, data, *FLAGS, ok=False)
    assert out["unavailable"] == {"overnight": "update_only", "events": "original_mismatch"}
    assert out["display_sections"] == ["overnight"]
    assert out["status"] == "incomplete" and out["requests"] == 1
    assert not read(root, "history?entity=GLOBAL&kind=summary")["items"]
    assert not read(root, "history?entity=KR.010060&kind=stock")["items"]
