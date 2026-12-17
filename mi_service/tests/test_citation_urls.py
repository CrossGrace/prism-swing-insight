"""Local fixtures based on Perplexity Agent web-search documentation."""
import json

import pytest

from mi_service.store import connect
from mi_service.tests.test_collect import root, read, run, sample, two_days
from mi_service.tests.test_sections import change

# Illustrative web-search URL shapes, adapted to numeric Agent result IDs.
CLEAN = "https://example.invalid/reference/"
QUERY = "https://example.invalid/watch?v=fixture"


def response(extra, ids=(1, 2)):
    data = sample()
    results = data["responses"]["GLOBAL"]["output"][0]["results"]
    results[0]["url"] = CLEAN
    results.append(dict(results[0], **extra))
    change(data, "GLOBAL", "events", dict(summary="offline", source_ids=list(ids)))
    return data


def test_mixed_official_urls(root):
    data = response(dict(id=2, url=QUERY))
    result = run(root, data)
    assert result["status"] == "complete"
    row = read(root, "history?entity=GLOBAL&kind=summary")["items"][0]
    section = row["payload"]["content"]["items"][1]
    assert section["id"] == "events"
    assert [s["url"] for s in section["sources"]] == [CLEAN]
    assert section["sources"][0]["publishedAt"] == "2025-12-15T04:00:00.000000+00:00"
    assert section["excludedSources"] == 1
    with connect(root) as db:
        assert "youtube" not in "".join(db.iterdump())


@pytest.mark.parametrize("extra,code", [
    (dict(url=QUERY), "query"), (dict(url=CLEAN+"#private"), "fragment"),
    (dict(url="http://example.com/news"), "scheme"),
    (dict(url="https://private@example.com/news"), "authority"),
    (dict(url="https://example.com:bad/news"), "authority"),
    (dict(url="https://[private"), "authority"),
    (dict(url="https://example.com/\nprivate"), "format"),
    (dict(url=None), "format"), (dict(title=None), "title"),
])
def test_no_usable_evidence(root, extra, code):
    out = run(root, response(dict(extra, id=2), ids=(2,)), ok=False)
    assert out["status"] == "incomplete" and out["requests"] == 10
    assert out["reason"] == "invalid_response"
    assert out["unavailable"] == {"events": "citation_"+code}
    receipts = read(root, "receipts")["items"]
    assert receipts[1]["reason"] == "partial_sections:events=citation_"+code
    assert "private" not in json.dumps([out, receipts])
    with connect(root) as db:
        assert not db.execute("SELECT 1 FROM records").fetchone()


@pytest.mark.parametrize("extra,ids", [
    (dict(id=1, url=QUERY), (1,)), (dict(id=2), (1, 1)), (dict(id=2), (1, 9)),
    (dict(id=2, url=CLEAN, date="2025-12-18"), (1, 2)),
    (dict(id=2, url=QUERY, published_at="2025-12-18T00:00:00Z"), (1, 2)),
])
def test_bad_identity_and_future_never_rescued(root, extra, ids):
    out = run(root, response(extra, ids), ok=False)
    assert out["reason"] == "invalid_response" and out["status"] == "incomplete"
    assert not read(root, "history?kind=summary&entity=GLOBAL")["items"]


def test_both_dates_resume_with_cited_evidence(root):

    days = json.loads(json.dumps(two_days()).replace("2025-", "2026-"))
    flags = ("--late", "--max-requests", "25", "--budget", "88")
    for i, data in enumerate(days):
        target = data["sessions"][0]["date"]
        links = data["responses"]["GLOBAL"]["output"][0]["results"]
        links[:] = [dict(id=1, url=QUERY, title="fixture", date="2026-02-19", last_updated="2026-05-20")]
        if not i:
            first = run(root, data, "--day", target, *flags, ok=False)
            assert first["requests"] == 10
        failed = run(root, data, "--day", target, *flags, "--retry", ok=False)
        assert failed["requests"] == (10 if i else 1)
        assert failed["coverage"] == "missing_sections"
    assert len(read(root, "receipts?limit=100")["items"]) == 48
    assert not read(root, "history?kind=summary&entity=GLOBAL")["items"]
    for data in days:
        target = data["sessions"][0]["date"]
        # Adapt the official Agent response example, using another unique ID.
        links = data["responses"]["GLOBAL"]["output"][0]["results"]
        links.append(dict(id=2, url="https://example.com/news", title="fixture",
                          source="web", date="2026-05-01", last_updated="2026-05-01"))
        for name in ("overnight", "events", "domestic"):
            change(data, "GLOBAL", name, dict(summary="offline", source_ids=[1, 2]))
        out = run(root, data, "--day", target, *flags, "--retry")
        assert out["requests"] == 2 and out["reason"] == "late"
        assert run(root, data, "--day", target, *flags)["requests"] == 0
    claims = [r for r in read(root, "receipts?limit=100")["items"] if r["status"] == "claimed"]
    assert len(claims) == 25 and sum(r["units"] for r in claims) == 88
    path = "history?kind=summary&entity=GLOBAL"
    assert not read(root, path+"&asOf=2026-12-17T00:00:00Z")["items"]
    rows = read(root, path)["items"]
    assert len(rows) == 2
    for row in rows:
        assert row["payload"]["phase"] == "late"
        for section in row["payload"]["content"]["items"]:
            assert section["excludedSources"] == 1
            source, = section["sources"]
            assert source["url"] == "https://example.com/news" and source["publishedAt"] is None
            assert source["date"] == "2026-05-01"
