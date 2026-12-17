"""Run on the #89 + #94 union. No providers or shared databases."""
from urllib.parse import urlencode

import pytest

from mi_service import store
from mi_service.tests.test_asof import AFTER, CUT, D, ENTITY, PARAMS, T, request, root, save

engine = pytest.importorskip("mi_service.indicators")
pytestmark = pytest.mark.skipif(not hasattr(engine, "_valid_cached_points"), reason="requires #94")
DAYS = ["2025-12-24", "2025-12-26", "2025-12-29", "2025-12-30", "2026-01-02"]
LAST = DAYS[-1]
START = {"from": LAST}


def bar(db, i=4, at=T, basis="unadjusted", **extra):
    payload = dict(open=10, low=9, high=20, close=10+i, volume=500, provider="KIS", price_basis=basis,
                   session=dict(sequence=i, calendar_source="KRX", calendar_revision="test",
                                calendar_quality="complete"))
    payload.update(extra)
    store.put(db, "series", ENTITY, DAYS[i], "ohlcv", basis+"-"+str(payload["close"]), "fixture",
              at, at, payload, "1d")


def persist(db, at=T, basis="unadjusted"):
    engine.materialize_default(db, entity=ENTITY, origin="fixture", price_basis=basis, cutoff=at)


@pytest.fixture
def history(root):
    with store.connect(root, write=True) as db, db:
        db.execute("BEGIN IMMEDIATE")
        store.ensure_indicator_materializations(db)
        for i in range(5):
            bar(db, i)
        persist(db)
    return root


def test_v1_same_snapshot_partial_global_and_paging(history, monkeypatch):
    with store.connect(history, write=True) as db, db:
        store.put(db, "summary", "GLOBAL", D, "test", "g", "fixture", T, T,
                  {"content": "limited"}, "daily", "partial")
        save(db, "summary", "oci", {"content": "company"})
    before = (history/"mi.sqlite3").read_bytes()
    reference = request(history, route="indicators", date=None, source="ohlcv", provider="KIS",
                        origin="fixture", priceBasis="unadjusted", to=LAST, **START)["items"][0]
    monkeypatch.setattr(engine, "calculate", lambda *a, **kw: pytest.fail("read-time calculation"))
    view = request(history, **START)
    assert view["schema"] == 1 and view["status"] == "partial"
    assert view["briefKinds"] == {"GLOBAL": "partial", ENTITY: "complete"}
    assert view["components"]["brief"] == "partial" and not view["pit"] and not view["decisionEligible"]
    assert view["chart"][0]["priceBasis"] == "unadjusted"
    assert len(view["indicator"]) == 16 and not view["indicatorsWithheld"]
    for p in view["indicator"]:
        assert p["barId"] == view["chart"][0]["id"] and p["materializedAt"] == T
        assert all(p[k] == v for k, v in reference["points"][p["indicator"]].items())
    points = {p["indicator"]: p for p in view["indicator"]}
    assert points["ma1"]["value"] == 12 and points["ma2"]["readiness"] == "warming_up"
    assert points["ma2"]["value"] is None
    page = request(history, limit=8, **START)
    rest = request(history, limit=8, indicatorOffset=page["indicatorNext"], **START)
    assert page["indicator"] + rest["indicator"] == view["indicator"] and rest["indicatorNext"] is None
    assert before == (history/"mi.sqlite3").read_bytes()


@pytest.mark.parametrize("stamp", ["available", "inserted", "publishedAt", "received_at", "observedAt",
                                   "windowEnd", "materialized"])
def test_v1_cutoff_and_no_older_cache(history, monkeypatch, stamp):
    old = request(history, **START)
    at = AFTER if stamp == "available" else CUT
    monkeypatch.setattr(store, "now", lambda: AFTER if stamp == "inserted" else at)
    with store.connect(history, write=True) as db, db:
        db.execute("BEGIN IMMEDIATE")
        metadata = {stamp: AFTER} if stamp not in ("available", "inserted", "materialized") else {}
        bar(db, at=at, close=19, **metadata)
        persist(db, AFTER)
    view = request(history, **START)
    if stamp == "materialized":
        assert view["chart"][0]["payload"]["close"] == 19
        assert not view["indicator"] and view["indicatorsWithheld"] == 16
    else:
        assert view == old
    if not metadata:
        updated = request(history, asOf=AFTER, **START)
        assert updated["indicator"][1]["value"] == 13
        assert updated["indicator"][1]["source_revision"] != old["indicator"][1]["source_revision"]


def test_v1_prior_dependency_and_basis(history):
    with store.connect(history, write=True) as db, db:
        db.execute("BEGIN IMMEDIATE")
        for i in range(5):
            bar(db, i, basis="adjusted", close=11)
        persist(db, basis="adjusted")
        bar(db, i=0, at=CUT, close=15)
    view = request(history, **START)
    assert len(view["chart"]) == 2 and view["indicatorsWithheld"] == 16
    assert {p["priceBasis"] for p in view["indicator"]} == {"adjusted"}
    assert view["indicator"][1]["value"] == 11
    assert len(request(history, asOf=T, limit=32, **START)["indicator"]) == 32


@pytest.mark.parametrize("extra", [dict(expiresAt=CUT), dict(status="stale"),
                                   dict(daily_finality={"status": "provisional"})])
def test_v1_expiry_or_provisional(root, extra):
    with store.connect(root, write=True) as db, db:
        db.execute("BEGIN IMMEDIATE")
        store.ensure_indicator_materializations(db)
        bar(db, **extra)
        persist(db)
    if "expiresAt" in extra:
        assert request(root, asOf=T)["indicator"]
    view = request(root)
    assert not view["chart"] and not view["indicator"] and view["status"] == "empty"


@pytest.mark.parametrize("field", ["source_revision", "available_at", "plot_date", "readiness"])
def test_v1_invalid_point_never_recalculated(root, monkeypatch, field):
    original = engine.put_indicator_materialization

    def corrupt(*a, **kw):
        kw["payload"]["points"]["ma1"][field] = "a"*64 if field == "source_revision" else "PRIVATE"
        return original(*a, **kw)

    monkeypatch.setattr(engine, "put_indicator_materialization", corrupt)
    with store.connect(root, write=True) as db, db:
        db.execute("BEGIN IMMEDIATE")
        store.ensure_indicator_materializations(db)
        bar(db)
        persist(db)
    view = request(root)
    assert view["chart"] and not view["indicator"] and view["components"]["indicator"] == "unverified"


def test_real_cli_asof_v1(history):
    from mi_service.tests.test_service import http, service

    with service(history) as port:
        assert http(port, "asof?" + urlencode({**PARAMS, **START})) == (200, request(history, **START))


def test_v1_claimed_job_cannot_use_direct_receipt(root):
    from mi_service.providers import Job, receipt

    job = Job("ohlcv", ENTITY, LAST, "unadjusted-14", "1d")
    with store.connect(root, write=True) as db, db:
        db.execute("BEGIN IMMEDIATE")
        store.ensure_indicator_materializations(db)
        receipt(db, job, "claimed", at=T)
        bar(db)
        receipt(db, job, "complete", at=AFTER)
        persist(db, AFTER)
    assert not request(root)["chart"]
    view = request(root, asOf=AFTER)
    assert view["chart"][0]["receiptAt"] == AFTER and view["indicator"]


def test_v1_deadline(history, monkeypatch):
    from mi_service import asof

    monotonic = asof.monotonic
    watermark = engine._input_watermark

    def expire(*a, **kw):
        monkeypatch.setattr(asof, "monotonic", lambda: monotonic() + 3)
        return watermark(*a, **kw)

    monkeypatch.setattr(engine, "_input_watermark", expire)
    assert request(history, 503, **START) == {"error": "request_timeout"}


def test_v1_collector_output_and_pending_session(tmp_path):
    from mi_service.tests.test_kis_collector import FixtureProvider, SessionCalendar, calendar_payload, collect_once

    path = tmp_path/"isolated"
    calendar = SessionCalendar(calendar_payload(days=125))
    with store.connect(path, init="archive", write=True):
        pass
    collect_once(path, calendar, FixtureProvider(calendar), lookback_days=125, collect_minutes=False)
    cut = store.now()
    for entity in (ENTITY, "INDEX.KOSPI", "INDEX.KOSDAQ"):
        basis = "unadjusted" if entity == ENTITY else "index_reported"
        view = request(path, date=store.local_day(cut), asOf=cut, entity=entity,
                       **{"from": calendar.sessions[-2].date})
        assert view["briefKinds"]["GLOBAL"] == "missing_at_cutoff" and view["status"] == "partial"
        assert [row["day"] for row in view["chart"]] == [calendar.sessions[-2].date]
        assert len(view["indicator"]) == 16
        assert all(p["priceBasis"] == basis and p["ready"] for p in view["indicator"])


def test_v1_invalid_revision_hides_old_success(history):
    old = request(history, asOf=T, **START)
    with store.connect(history, write=True) as db, db:
        bar(db, at=CUT, close=100)
    assert request(history, asOf=T, **START) == old
    view = request(history, **START)
    assert not view["chart"] and not view["indicator"]
    assert view["revisionIssues"][0]["problem"] == "projection_rejected"
