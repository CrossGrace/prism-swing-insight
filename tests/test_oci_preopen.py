"""Synthetic MI fixtures only, with the real local HTTP handler."""
import asyncio
import json
from datetime import timedelta

import pytest

from mi_service import indicators, store
from tools import oci_preopen as paper
from tools.oci_preopen_snapshot import reader


@pytest.fixture
def archive(tmp_path, monkeypatch):
    root = tmp_path / "mi"
    with store.connect(root, write=True, init="fixture") as db, db:
        db.execute("BEGIN IMMEDIATE")
        store.ensure_indicator_materializations(db)

    def add(day, kind="series", value=100000, at=None, entity=paper.OCI, **extra):
        receipt_day = paper.CALENDAR[paper.CALENDAR.index(day)+1] if kind == "series" else day
        at = store.instant(at or receipt_day + "T08:20:00+09:00")
        monkeypatch.setattr(store, "now", lambda: at)
        with store.connect(root, write=True) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if kind == "series":
                payload = dict(provider="KIS", price_basis="unadjusted", high=value, low=value,
                               open=value, close=value, volume=123,
                               session=dict(sequence=paper.CALENDAR.index(day), calendar_source="KRX",
                                            calendar_revision="fixture", calendar_quality="complete"), **extra)
                store.put(db, kind, entity, day, "ohlcv", str(value), "fixture", at, at, payload, "1d")
                indicators.materialize_default(db, entity=entity, origin="fixture",
                                               price_basis="unadjusted", cutoff=at)
            else:
                store.put(db, kind, entity, day, "test", "fixture", "fixture", at, at,
                          dict(content="fixture", **extra))
    return reader(root), add


def model(calls, action="ALLOW"):
    async def reply(req, key):
        calls.append(req)
        return dict(action=action, request=key, model=req["model"], effort=req["effort"],
                    evidence_ids=[e["id"] for e in req["evidence"] if e["entity"] == paper.OCI][:1])
    return reply


def test_wire_to_order_and_restart(archive, tmp_path):
    get, add = archive
    for d in paper.CALENDAR[15:20]:
        add(d)
    day = paper.DATES[0]
    add(day, "sector", entity="SECTOR")
    add(day, "market", entity="GLOBAL")
    add(day, "summary")
    add(day, value=120000)
    calls = []
    ledger = tmp_path / "ledger"

    def run(**kwargs):
        return asyncio.run(paper.replay(get, "fixture", ledger, fixture=model(calls), **kwargs))

    original = run()
    assert len(original["rows"]) == 34 and original["decisions"] == original["orders"] == 2
    assert original["rows"][0]["paperOrder"]["limitKRW"] == 100000
    assert original["fills"] == 0 and original["netPct"] is None
    assert {e["kind"] for e in calls[0]["evidence"]} == {"market", "sector", "series", "indicator", "summary"}
    assert calls[0]["quality"]["brief"]["GLOBAL"] == "missing_at_cutoff"
    assert all(e.get("close", 0) != 120000 for e in calls[0]["evidence"])
    assert run() == original and len(calls) == 2
    with pytest.raises(ValueError):
        run(pricing=paper.Pricing(50))
    add(paper.CALENDAR[19], at=day+"T08:40:00.000001+09:00", value=130000)
    assert run()["rows"][0] == original["rows"][0] and len(calls) == 2


def test_no_price_no_laundering_and_wait(archive, tmp_path):
    get, add = archive
    a, b, c = paper.DATES[:3]
    add(a, "summary", publishedAt=a+"T08:40:00.000001+09:00")
    add(b, "summary", publishedAt=b+"T08:00:00+09:00")
    add(c, "summary", observationDate="2026-12-18")
    for action in ("ALLOW", "WAIT", "AVOID"):
        calls = []
        out = asyncio.run(paper.replay(get, "fixture", tmp_path/action, fixture=model(calls, action)))
        assert len(calls) == out["decisions"] == 1 and not out["orders"]
        assert out["rows"][1]["reason"] == ("NO_PRIOR_CLOSE" if action == "ALLOW" else None)
        assert out["rows"][0]["reason"] == out["rows"][2]["reason"] == "NO_TIMELY_OCI"


def test_claim_survives_failure_and_conflict(tmp_path):
    req = dict(date=paper.DATES[0], lane="fixture", model="gpt-6-luna", effort="max", evidence=[dict(entity=paper.OCI, id="a")])
    calls = []

    async def fail(*args):
        calls.append(1)
        raise TimeoutError()

    assert asyncio.run(paper.decide(tmp_path, req, fail))[1] == "MODEL_UNVERIFIED"
    assert asyncio.run(paper.decide(tmp_path, req, fail))[1] == "CLAIM_UNRESOLVED"
    with pytest.raises(ValueError):
        asyncio.run(paper.decide(tmp_path, dict(req, effort="other"), fail))
    assert calls == [1]


@pytest.mark.parametrize("price,unit", [(2000, 5), (5000, 10), (20000, 50),
                                         (50000, 100), (200000, 500), (500000, 1000)])
def test_grid(price, unit):
    assert paper.tick(price-1) < paper.tick(price) == unit
    assert paper.Pricing().price(price) == price
    assert paper.Pricing(-1, 1).price(price) is None
    assert paper.Pricing(50).price(199900) == 200500
    with pytest.raises(ValueError):
        paper.Pricing(102, 101, 99)


def test_calendar():
    assert len(paper.DATES) == 34 and paper.DATES[-1] == "2026-12-17"
    day = "2026-11-19"
    assert paper.session(day, "09:00") - paper.session(day, "08:40") == timedelta(minutes=80)
    assert paper.session(day, "15:30") == paper.utc(day+"T16:30:00+09:00")


def test_full_synthetic_calibrate_freeze_then_holdout(archive, tmp_path):
    get, add = archive
    for i, day in enumerate(paper.CALENDAR[:-1]):
        add(day, value=100000 + 100*i)
    calls = []
    folder = tmp_path/"claims"

    async def fixture(req, key):
        choice = ("ALLOW", "WAIT", "AVOID")[paper.DATES.index(req["date"]) % 3]
        assert req["lane"] == "fixture"
        assert any(e.get("period") == 20 for e in req["evidence"])
        return await model(calls, choice)(req, key)

    def run(bp, early):
        return asyncio.run(paper.replay(get, "fixture", folder, paper.Pricing(bp),
                                        fixture=fixture, calibration=early))
    early = run(0, True)
    alternative = run(-20, True)
    assert early["dates"] == len(calls) == 21 and early["orders"] == alternative["orders"] == 7
    assert all(req["date"] < "2026-12" for req in calls)
    assert early["rows"][0]["paperOrder"] != alternative["rows"][0]["paperOrder"]
    frozen = run(0, False)
    assert frozen["splits"]["holdout"] == dict(dates=13, decisions=13, orders=5, fills=0, netPct=None)
    assert frozen["decisions"] == 34 and frozen["orders"] == 12 and frozen["skips"] == 0
    assert frozen == run(0, False) and len(calls) == 34
    with pytest.raises(ValueError):
        run(-20, True)
    (tmp_path/"synthetic.json").write_text(json.dumps(frozen))


def test_fixture_lane_and_invalid_seal_fail_closed(archive, tmp_path):
    get, add = archive
    add(paper.DATES[0], "summary")
    with pytest.raises(ValueError):
        asyncio.run(paper.replay(get, "archive", tmp_path/"unsafe", fixture=model([])))
    assert paper.context(get, "archive", paper.DATES[0])[1] == "MI_ASOF_UNAVAILABLE"

    def projected(route, **params):
        data = get(route, **params)
        data["lane"] = "archive"
        if route == "asof":
            for row in data["brief"] + data["previous"]:
                row.update(origin="observed", receiptAt=row["available"])
        return data

    class BadHost:
        def verify_original(self, day):
            return {"digest": "not a packet"}

        async def decide(self, *args):
            pytest.fail("archive is not eligible")

    out = asyncio.run(paper.replay(projected, "archive", tmp_path/"archive"))
    assert out["rows"][0]["reason"] == "UNSEALED_ASOF" and out["decisions"] == 0
    out = asyncio.run(paper.replay(projected, "archive", tmp_path/"archive", sealed_host=BadHost()))
    assert out["rows"][0]["reason"] == "SEAL_UNVERIFIED"


def test_cache_corruption_and_price_bands(tmp_path):
    req = dict(date=paper.DATES[0], lane="fixture", model="gpt-6-luna", effort="max", evidence=[dict(entity=paper.OCI, id="a")])
    calls = []
    assert asyncio.run(paper.decide(tmp_path, req, model(calls))) == ("ALLOW", None)
    saved = tmp_path / (req["date"] + ".result")
    data = json.loads(saved.read_text())
    data["answer"]["action"] = "WAIT"
    saved.write_text(json.dumps(data))
    with pytest.raises(ValueError):
        asyncio.run(paper.decide(tmp_path, req, model(calls)))
    assert len(calls) == 1
    assert paper.Pricing(100, 100, 50).price(100000) is None
    assert paper.Pricing().price(100001) is None


def test_disposable_tcp(tmp_path):
    from threading import Thread
    from mi_service.api import Server
    root = tmp_path / "local"
    with store.connect(root, write=True, init="fixture"):
        pass
    try:
        server = Server(root, 0)
    except PermissionError:
        pytest.skip("loopback socket denied")
    with server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            req, reason, close = paper.context(reader(root, server.server_port), "fixture", paper.DATES[-1])
            assert reason == "NO_TIMELY_OCI" and close is None
            assert req["indicatorStatus"] == "missing_or_unverified"
        finally:
            server.shutdown()
            thread.join(2)


def test_missing_indicator_service_does_not_erase_prior_close(archive):
    get, add = archive
    add(paper.CALENDAR[19])

    def limited(route, **params):
        if route == "indicators":
            raise OSError()
        return get(route, **params)

    req, reason, close = paper.context(limited, "fixture", paper.DATES[0])
    assert reason is None and close == 100000 and req["indicatorStatus"] == "unavailable"


def test_claim_concurrency(tmp_path):
    async def race():
        req = dict(date=paper.DATES[0], lane="fixture", model="gpt-6-luna", effort="max",
                   evidence=[dict(entity=paper.OCI, id="a")])
        calls = []
        entered, release = asyncio.Event(), asyncio.Event()

        async def pending(packet, key):
            entered.set()
            await release.wait()
            return await model(calls)(packet, key)

        first = asyncio.create_task(paper.decide(tmp_path, req, pending))
        await asyncio.wait_for(entered.wait(), 1)
        second = await paper.decide(tmp_path, req, model(calls))
        release.set()
        results = [await first, second]
        assert len(calls) == 1 and set(results) == {("ALLOW", None), (None, "CLAIM_UNRESOLVED")}
    asyncio.run(race())
