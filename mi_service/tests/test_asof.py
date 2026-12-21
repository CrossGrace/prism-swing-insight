"""HTTP wire requests against isolated stores, without requiring a TCP socket."""
import json
import sqlite3
from io import BytesIO
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest

from mi_service import store
from mi_service.api import Handler
from mi_service.store import connect, instant, put

D = "2026-01-05"
T = instant(D+"T09:00:00+09:00")
CUT = instant(D+"T09:02:00+09:00")
AFTER = instant(D+"T09:02:00.000001+09:00")
ENTITY = "KR.010060"
PARAMS = dict(entity=ENTITY, date=D, asOf=CUT)


def request(root, status=200, method="GET", suffix="", route="asof", **changes):
    params = {k: v for k, v in dict(PARAMS, **changes).items() if v is not None}
    target = "/v1/" + route + "?" + urlencode(params) + suffix
    raw = f"{method} {target} HTTP/1.1\r\nHost: 127.0.0.1:1234\r\n\r\n"
    out = BytesIO()
    stream = SimpleNamespace(makefile=lambda *args: BytesIO(raw.encode()), sendall=out.write)
    Handler(stream, ("127.0.0.1", 1), SimpleNamespace(root=root, server_port=1234))
    headers, body = out.getvalue().split(b"\r\n\r\n", 1)
    assert int(headers.split()[1]) == status and b"Cache-Control: no-store" in headers
    assert b"PRIVATE" not in body
    return json.loads(body)


@pytest.fixture
def root(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "now", lambda: T)
    path = tmp_path/"test"
    with connect(path, write=True, init="fixture"):
        pass
    return path


def save(db, kind, version, payload, d=D, slot="daily", stamp=T, entity=ENTITY, source="test"):
    put(db, kind, entity, d, source, version, "fixture", stamp, stamp, payload, slot)


def test_empty_and_readonly(root):
    before = (root/"mi.sqlite3").read_bytes()
    view = request(root, asOf="2026-01-04T23:59:59Z")
    assert view["status"] == "empty" and not view["pit"] and view["dailyStatus"] == "no_run"
    assert all(view[k] == [] for k in ("raw", "brief", "previous", "chart", "indicator"))
    for method in ("POST", "PUT", "PATCH", "DELETE"):
        request(root, 405, method)
    with connect(root) as db:
        assert db.execute("PRAGMA query_only").fetchone()[0]
        with pytest.raises(sqlite3.OperationalError):
            db.execute("DELETE FROM receipts")
    assert before == (root/"mi.sqlite3").read_bytes()


@pytest.mark.parametrize("bad", [
    dict(date=None), dict(asOf=None), dict(entity=None), dict(asOf="2026-01-05T09:00:00"),
    dict(date="2026-01-04"), dict(date="2026-02-30"), dict(asOf="2099-01-01T00:00:00Z", date="2099-01-01"),
    dict(suffix="&date="+D), dict(limit=101), dict(limit=0), dict(interval="hour"),
    dict(chartOffset=-1), dict(previousLimit=101), dict(**{"from": "2026-01-06"}), dict(extra="PRIVATE"),
])
def test_validation(root, bad):
    assert request(root, 400, **bad) == {"error": "invalid_request"}


def test_whole_snapshot_invariant(root, monkeypatch):
    with connect(root, write=True) as db, db:
        for kind in ("market", "sector", "stock"):
            save(db, kind, "one", dict(value=1, apiKey="PRIVATE"))
        save(db, "summary", "one", dict(content="first"))
        for d in ("01", "03", "02"):
            save(db, "summary", "prev", dict(content=d), "2026-01-"+d)
        save(db, "series", "one", dict(close=1), slot="1m:090000")
    args = dict(interval="1m", previousLimit=2)
    old = request(root, **args)
    assert [r["kind"] for r in old["raw"]] == ["market", "sector", "stock"]
    assert [s["payload"]["content"] for s in old["previous"]] == ["02", "03"]
    assert old["previousTruncated"] and old["brief"][0]["vintage"] == "one"
    assert old["chart"][0]["priceBasis"] == "unknown"
    with connect(root, write=True) as db, db:
        save(db, "market", "two", dict(value=2), stamp=AFTER)
        save(db, "stock", "later", dict(sections=[dict(windowEnd=AFTER, text="later")]), stamp=CUT)
        save(db, "sector", "two", dict(observedAt=AFTER, value=3), stamp=CUT)
        save(db, "series", "future", dict(close=10), slot="1m:090200", stamp=CUT)
        save(db, "series", "daily", dict(close=20), slot="1d")
        save(db, "summary", "two", dict(content="second"), stamp=AFTER)
        db.execute("INSERT INTO receipts(at,day,source,status,reason) VALUES (?,?,?,?,?)",
                   (AFTER, D, "daily.v1", "missing", "PRIVATE"))
        monkeypatch.setattr(store, "now", lambda: AFTER)
        save(db, "summary", "imported", dict(content="late"), "2026-01-04")
        save(db, "series", "new", dict(close=2), slot="1m:090100", stamp=CUT)
    assert request(root, **args) == old
    assert not request(root)["chart"]
    later = request(root, asOf=AFTER, **args)
    assert later["brief"][0]["vintage"] == "two"
    assert later["raw"][0]["payload"]["value"] == 2
    assert len(later["chart"]) == 2
    with connect(root, write=True) as db, db:
        db.execute("UPDATE summary SET payload='{}' WHERE vintage='imported'")
        db.execute("UPDATE series SET payload='{}' WHERE vintage='future'")
        db.execute("UPDATE receipts SET status='complete' WHERE at>?", (CUT,))
    assert request(root, **args) == old
    assert request(root, 503, asOf=AFTER, **args)["error"] == "record_mismatch"


def test_paging_and_bases(root):
    with connect(root, write=True) as db, db:
        for i in range(4):
            save(db, "sector", str(i), dict(value=i), entity="SECTOR."+str(i))
            save(db, "series", str(i), dict(close=i+1, priceBasis=("raw", "adjusted")[i%2]),
                 d="2026-01-04", slot="1d", source="test"+str(i//2))
    full = request(root)
    one = request(root, limit=2)
    two = request(root, limit=2, chartOffset=one["chartNext"], rawOffset=one["rawNext"])
    for k in ("chart", "raw"):
        assert len(full[k]) == 4 and full[k] == one[k]+two[k] and two[k+"Next"] is None
    assert {b["priceBasis"] for b in full["chart"]} == {"raw", "adjusted"}


def test_archive_import_receipt(root, tmp_path, monkeypatch):
    from mi_service import imports
    path = tmp_path/"archive"
    monkeypatch.setattr(imports, "now", lambda: AFTER)
    with connect(path, write=True, init="archive") as db:
        imports.ingest(db, [dict(report_date=D, ticker="010060", collected_at=T, phase="preopen",
                           sections=[dict(summary="stored", sources=[dict(title="fixture")])])], False)
    assert request(path)["status"] == "empty"
    view = request(path, asOf=AFTER)
    assert view["brief"][0]["origin"] == "reconstructed" and not view["pit"]
    assert view["raw"][0]["receiptAt"] == AFTER
    assert request(path, route="today", date=None)["current"]


def test_persisted_points(root):
    with connect(root, write=True) as db, db:
        save(db, "series", "bar", dict(close=3, priceBasis="adjusted"), d="2026-01-04", slot="1d")
        for kind in ("market", "sector", "stock"):
            save(db, kind, "one", dict(value=1))
        for entity in ("GLOBAL", ENTITY):
            save(db, "summary", "day", dict(content="stored"), entity=entity)
        save(db, "summary", "prior", dict(content="prior"), d="2026-01-04")
        db.execute("""CREATE TABLE daily_indicator_points(id,entity,d,indicator,value,ready,readiness,
            plot_date,plot_status,displacement_sessions,version,config_hash,source,source_revision,
            origin,source_quality,captured,available,t,calendar_quality)""")
        for key, value, stamp, plot in (("a", 42, CUT, None), ("b", 99, AFTER, None),
                                         ("c", 88, CUT, "2026-01-06")):
            db.execute("INSERT INTO daily_indicator_points VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       (key, ENTITY, "2026-01-04", "ma1", value, 1, "ready", plot, "ok", 0, "v",
                        "config", "test", key, "fixture", "complete", T, T, stamp, "complete"))
        db.execute("PRAGMA user_version=2")
    assert not request(root, asOf=T)["indicator"]
    view = request(root)
    assert view["status"] == "partial" and view["schema"] == 2
    assert view["indicator"] == [] and view["indicatorsWithheld"] == 1
    assert request(root, asOf=AFTER)["components"]["indicator"] == "unverified"
    with pytest.raises(ValueError):
        with connect(root, write=True):
            pass


def test_real_cli_asof(root):
    from mi_service.tests.test_service import service, http
    with connect(root, write=True) as db, db:
        save(db, "market", "a", dict(value=1))
        save(db, "market", "b", dict(value=2), stamp=AFTER)
    with service(root) as port:
        from time import monotonic
        target = "asof?" + urlencode(dict(PARAMS, interval="1m", limit=1))
        start = monotonic()
        response = http(port, target)
        assert monotonic() - start < 3
        assert response == (200, request(root, interval="1m", limit=1))
        assert http(port, target, method="POST")[0] == 405


def test_eligible_revision_before_paging(root):
    with connect(root, write=True) as db, db:
        save(db, "stock", "before", dict(value=1))
        save(db, "stock", "at", dict(value=2), stamp=CUT)
        save(db, "stock", "newer", dict(value=3), stamp=CUT)
        db.execute("UPDATE stock SET available=? WHERE vintage='newer'", (AFTER,))
        save(db, "sector", "future", dict(value=4, window={"start": T, "end": AFTER}))
        save(db, "market", "future", dict(value=5, observationDate=D, observedAt=AFTER))
        save(db, "market", "private", dict(text="Bearer PRIVATE"))
    assert [v["vintage"] for v in request(root, limit=1)["raw"]] == ["at"]
    assert request(root, limit=1)["rawNext"] is None
    assert request(root, asOf=T)["raw"][0]["vintage"] == "before"
    assert request(root, asOf=AFTER)["raw"][-1]["vintage"] == "newer"


def test_receipt_is_per_vintage(root):
    from mi_service.providers import Job, receipt
    with connect(root, write=True) as db, db:
        for vintage, at in [("one", T), ("two", AFTER)]:
            stamp = T if vintage == "one" else CUT
            save(db, "stock", vintage, dict(value=1), stamp=stamp, source="dart")
            receipt(db, Job("dart", ENTITY, D, vintage), "complete", at=at)
    assert request(root)["raw"][0]["vintage"] == "one"
    assert request(root, asOf=AFTER)["raw"][0]["vintage"] == "two"


@pytest.mark.parametrize("marker", [{"stage_mock": True}, {"mockLabel": "PRIVATE"},
                                     {"source_class": "demo-source"}, {"generated": True}])
def test_mock_before_projection(tmp_path, monkeypatch, marker):
    from mi_service import imports
    root = tmp_path/"archive"
    monkeypatch.setattr(store, "now", lambda: T)
    monkeypatch.setattr(imports, "now", lambda: T)
    with connect(root, write=True, init="archive") as db:
        imports.ingest(db, [dict(report_date=D, ticker="010060", collected_at=T, phase="preopen",
                           sections=[dict(summary="stored", sources=[dict(hidden=[marker])])])], False)
    assert request(root, 503) == {"error": "untrusted_provenance"}


@pytest.mark.parametrize("quality", ["error", "missing", "stale"])
def test_latest_problem_blocks_previous_value(root, quality):
    with connect(root, write=True) as db, db:
        save(db, "market", "old", dict(value=1, status="stale"))
        put(db, "market", ENTITY, D, "test", "new", "fixture", CUT, CUT,
            {"indicators": [{"status": "stale", "value": 2}]} if quality == "stale" else {},
            quality="complete" if quality == "stale" else quality)
    view = request(root)
    assert not view["raw"] and view["rawKinds"]["market"] == quality
    assert view["revisionIssues"][0]["vintage"] == "new"
    assert request(root, asOf=T)["rawKinds"]["market"] == "stale"


def test_payload_consistency(root):
    with connect(root, write=True) as db, db:
        save(db, "market", "a", dict(value=1))
        db.execute("""UPDATE market SET payload='{"value":9876}'""")
    assert request(root, 503) == {"error": "record_mismatch"}


def test_response_budget(root):
    from datetime import date, timedelta
    from time import monotonic
    with connect(root, write=True) as db, db:
        for i in range(40):
            d = date.fromisoformat(D) - timedelta(days=i+1)
            save(db, "summary", str(i), dict(content="가"*9400), d=d.isoformat())
    start = monotonic()
    assert request(root, 413, previousLimit=40) == {"error": "response_too_large"}
    assert len(request(root, previousLimit=5)["previous"]) == 5
    assert monotonic() - start < 3


def test_unclosed_indicator(root):
    with connect(root, write=True) as db, db:
        save(db, "series", "bar", dict(close=3, priceBasis="raw", last="090000"), slot="1d")
        db.execute("""CREATE TABLE daily_indicator_points(id,entity,d,indicator,value,ready,readiness,
            plot_date,plot_status,displacement_sessions,version,config_hash,source,source_revision,
            origin,source_quality,captured,available,t,calendar_quality)""")
        db.execute("INSERT INTO daily_indicator_points VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                   ("a", ENTITY, D, "ma1", 42, 1, "ready", D, "same_day", 0, "v",
                    "config", "test", "bad", "fixture", "complete", T, T, T, "complete"))
    view = request(root)
    assert not view["indicator"] and view["components"]["indicator"] == "unverified"


def test_failed_receipt_without_payload(root):
    from mi_service.providers import Job, receipt
    with connect(root, write=True) as db, db:
        save(db, "stock", "old", dict(value=1), source="dart")
        receipt(db, Job("dart", ENTITY, D, "old"), "complete", at=T)
        receipt(db, Job("dart", ENTITY, D, "new"), "error", at=CUT)
    assert request(root, asOf=T)["raw"][0]["vintage"] == "old"
    view = request(root)
    assert not view["raw"] and view["revisionIssues"][0]["vintage"] == "new"


def test_deadline_includes_serialization(root, monkeypatch):
    from mi_service import api, asof
    encode = api.encode
    clock = [0]
    monkeypatch.setattr(asof, "monotonic", lambda: clock[0])

    def slow(value):
        if "error" not in value:
            clock[0] += 2
        return encode(value)

    monkeypatch.setattr(api, "encode", slow)
    assert request(root, 503) == {"error": "request_timeout"}
    assert clock[0] == 2


@pytest.mark.parametrize("change", ["none", "early", "unknown", "mixed", "revision", "payload", "dependency", "raw", "adjusted"])
def test_indicator_dependencies(root, change):
    # A stored two-day test point, including the WS0017 digest of both input IDs.
    previous = "2026-01-04"
    with connect(root, write=True) as db, db:
        for d in (previous, D):
            basis = "raw"
            if d == previous and change in ("unknown", "mixed"):
                basis = "unknown" if change == "unknown" else "adjusted"
            save(db, "series", "bar", dict(open=1, high=2, low=1, close=2, volume=3,
                 priceBasis=basis, last="090000"), d=d, slot="1d")
        ids = [r[0] for r in db.execute("SELECT id FROM series ORDER BY day")]
        config = {"ma_periods": [2, 20, 60, 120]}
        version = "mi-daily-indicators-v1"
        revision = store.digest(["test", "fixture", version, store.digest(config), ids,
                                 "source_bar_dates", "unverified", [previous, D]])
        if change == "revision":
            revision = "f"*64
        fields = [ENTITY, D, "ma1", version, store.digest(config), "test", "fixture", revision,
                  2.0, True, "ready_partial_source", D, "same_day", "partial", T, T,
                  "source_bar_dates", "unverified"]
        db.execute("""CREATE TABLE daily_indicator_points(id,entity,d,indicator,version,config_hash,
            source,origin,source_revision,value,ready,readiness,plot_date,plot_status,source_quality,
            captured,available,calendar_source,calendar_quality,config,displacement_sessions,t)""")
        db.execute("INSERT INTO daily_indicator_points VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                   (store.digest(fields), *fields, store.encode(config), 0, T if change == "early" else CUT))
        if change == "payload":
            db.execute("UPDATE daily_indicator_points SET value=999")
        if change == "dependency":
            db.execute("UPDATE series SET inserted=? WHERE day=?", (AFTER, previous))
    view = request(root)
    if change in ("raw", "adjusted"):
        assert view["indicator"][0]["priceBasis"] == "raw"
        with connect(root, write=True) as db, db:
            save(db, "series", "B", dict(open=1, high=3, low=1, close=3, volume=4,
                 priceBasis=change, last="090000"), slot="1d", stamp=AFTER)
        assert request(root) == view
        revised = request(root, asOf=AFTER)
        prices = {(b["vintage"], b["priceBasis"]) for b in revised["chart"] if b["day"] == D}
        assert prices == ({("B", "raw")} if change == "raw" else {("bar", "raw"), ("B", "adjusted")})
        assert not revised["indicator"] and revised["indicatorsWithheld"] == 1
        assert revised["components"]["indicator"] == "unverified"
    elif change == "none":
        assert view["indicator"][0]["value"] == 2
        assert view["indicator"][0]["priceBasis"] == "raw"
        assert view["indicatorsWithheld"] == 0
    else:
        assert view["indicator"] == [] and view["indicatorsWithheld"] == 1
        assert view["components"]["indicator"] == "unverified"
    assert not view["decisionEligible"] and not view["pit"]


@pytest.mark.parametrize("quality", ["complete", "partial", "error", "missing", "stale"])
def test_failure_with_private_url(tmp_path, monkeypatch, quality):
    from mi_service import imports
    root = tmp_path/"archive"
    with connect(root, write=True, init="archive") as db:
        for stamp, status in [(T, "complete"), (CUT, quality)]:
            monkeypatch.setattr(store, "now", lambda: stamp)
            monkeypatch.setattr(imports, "now", lambda: stamp)
            url = "https://example.invalid/doc" + ("?page=PRIVATE" if stamp == CUT else "")
            section = dict(summary="stored", sources=[dict(url=url)], status=status)
            imports.ingest(db, [dict(report_date=D, ticker="010060", collected_at=stamp,
                                     phase="preopen", status=status, sections=[section])], False)
    before = request(root, asOf=T)
    assert before["raw"] and before["brief"] and not before["revisionIssues"]
    view = request(root)
    assert not view["raw"] and not view["brief"]
    reason = "projection_rejected" if quality in ("complete", "partial") else quality
    assert view["rawKinds"]["stock"] == reason
    assert {(i["kind"], i["problem"]) for i in view["revisionIssues"]} == {
        ("stock", reason), ("summary", reason)}
    assert "example.invalid" not in json.dumps(view)
    if quality == "complete":
        monkeypatch.setattr(store, "now", lambda: AFTER)
        monkeypatch.setattr(imports, "now", lambda: AFTER)
        with connect(root, write=True) as db:
            imports.ingest(db, [dict(report_date=D, ticker="010060", collected_at=AFTER, phase="preopen",
                               sections=[dict(summary="fixed", sources=[dict(url="https://example.invalid/doc")])])], False)
        assert request(root) == view
        recovered = request(root, asOf=AFTER)
        assert recovered["raw"][0]["payload"]["sections"][0]["summary"] == "fixed"
        assert recovered["brief"][0]["payload"]["content"][0]["summary"] == "fixed"
        assert not recovered["revisionIssues"]


def test_failure_with_future_window(root):
    with connect(root, write=True) as db, db:
        save(db, "stock", "old", {"value": 1})
        save(db, "stock", "new", dict(status="error", windowEnd=AFTER,
             url="https://example.invalid/doc?page=PRIVATE"), stamp=CUT)
    assert request(root)["raw"][0]["vintage"] == "old"
    assert request(root, asOf=AFTER)["rawKinds"]["stock"] == "error"


@pytest.mark.parametrize("status", ["error", "missing"])
def test_pair_receipt_scope(tmp_path, monkeypatch, status):
    from mi_service import imports
    root = tmp_path/"archive"
    monkeypatch.setattr(store, "now", lambda: T)
    monkeypatch.setattr(imports, "now", lambda: T)
    with connect(root, write=True, init="archive") as db, db:
        report = dict(report_date=D, captured_at=T, phase="preopen")
        imports.ingest(db, [
            dict(report, indicators=[dict(id="X", value=1)], executive_summary={"items": [{"text": "old"}]}),
            *[dict(report, ticker=ticker, sections=[dict(summary="old", sources=[dict(title="test")])])
              for ticker in ("010060", "005930")]], False)
        db.execute("""CREATE TABLE receipt_delivery_v1(seq INTEGER PRIMARY KEY, kind, entity,
                   due_state, due_at, announced_at, received_at, fingerprint)""")
        job = store.digest(["delivery.v1", "daily_pair", ENTITY, D, "r2"])
        seq = db.execute("""INSERT INTO receipts(job,source,target,day,vintage,at,status,reason,units)
            VALUES (?,'delivery.v1','import',?,'r2',?,?,?,0)""",
            (job, D, CUT, status, "invalid_delivery" if status == "error" else "no_delivery")).lastrowid
        db.execute("INSERT INTO receipt_delivery_v1 VALUES (?,?,?,?,?,?,?,?)",
                   (seq, "daily_pair", ENTITY, "due", T, None, CUT if status == "error" else None, "a"*64))
    before = request(root, asOf=T)
    assert len(before["raw"]) == len(before["brief"]) == 2 and not before["revisionIssues"]
    view = request(root)
    assert not view["raw"] and not view["brief"]
    assert view["rawKinds"]["market"] == view["rawKinds"]["stock"] == status
    assert {i["vintage"] for i in view["revisionIssues"]} == {"r2"}
    assert len(view["revisionIssues"]) == 4
    assert view["dailyStatus"] == "no_run" and not view["decisionEligible"] and not view["pit"]
    other = request(root, entity="KR.005930")
    assert [r["entity"] for r in other["raw"]] == [r["entity"] for r in other["brief"]] == ["KR.005930"]
    assert other["rawKinds"]["market"] == status and other["rawKinds"]["stock"] == "available"
    assert request(root, date="2026-01-06", asOf="2026-01-06T01:00:00Z")["previous"] == []
    with connect(root, write=True) as db, db:
        db.execute("UPDATE receipts SET job='wrong' WHERE seq=?", (seq,))
    assert request(root, asOf=T) == before
    assert request(root, 503) == {"error": "record_mismatch"}


@pytest.mark.parametrize("kind,component,payload", [
    ("market", "raw", {"text": "Bearer PRIVATE"}),
    ("sector", "raw", {"unlisted": "PRIVATE"}),
    ("stock", "raw", {"sections": [{"url": "https://[PRIVATE"}]}),
    ("summary", "brief", {"content": {"items": []}}),
    ("summary", "previous", {"content": [{"text": "password=PRIVATE"}]}),
    ("series", "chart", {"close": 4, "provider": "bad PRIVATE"}),
    ("series", "chart", {"close": 4, "priceBasis": "PRIVATE"}),
    ("series", "chart", {"value": 4, "url": "https://example.invalid/#PRIVATE"}),
])
def test_projection_rejection_owns_revision(root, kind, component, payload):
    d = "2026-01-04" if component == "previous" else D
    slot = "1m:090000" if kind == "series" else "daily"
    old = {"content": "old"} if kind == "summary" else {"value": 1}
    with connect(root, write=True) as db, db:
        save(db, kind, "old", old, d=d, slot=slot)
    before = request(root, interval="1m")
    assert before[component][0]["vintage"] == "old"
    with connect(root, write=True) as db, db:
        save(db, kind, "new", dict(payload, window={"end": AFTER}), d=d, slot=slot, stamp=CUT)
    assert request(root, interval="1m") == before
    view = request(root, interval="1m", asOf=AFTER)
    assert view[component] == [] and view.get(component+"Next") is None
    assert [(r["kind"], r["vintage"], r["problem"]) for r in view["revisionIssues"]] == [
        (kind, "new", "projection_rejected")]
    assert not view["pit"] and not view["decisionEligible"]
    with connect(root, write=True) as db, db:
        save(db, kind, "fixed", old, d=d, slot=slot, stamp=AFTER)
    recovered = request(root, interval="1m", asOf=AFTER)
    assert recovered[component][0]["vintage"] == "fixed" and not recovered["revisionIssues"]


def test_projection_waits_for_own_receipt(root):
    from mi_service.providers import Job, receipt
    with connect(root, write=True) as db, db:
        save(db, "stock", "old", {"value": 1}, source="dart")
        receipt(db, Job("dart", ENTITY, D, "old"), "complete", at=T)
        save(db, "stock", "independent", {"value": 2})
    before = request(root)
    with connect(root, write=True) as db, db:
        save(db, "stock", "new", {"url": "https://example.invalid/?PRIVATE"}, stamp=CUT, source="dart")
        receipt(db, Job("dart", ENTITY, D, "new"), "complete", at=AFTER)
    assert request(root) == before
    view = request(root, asOf=AFTER)
    assert [r["vintage"] for r in view["raw"]] == ["independent"]
    assert view["revisionIssues"][0]["source"] == "dart"


def test_projection_isolated_by_chart_series(root):
    with connect(root, write=True) as db, db:
        for version, provider, basis in (("old", "A", "raw"), ("other", "B", "raw"),
                                         ("adjusted", "A", "adjusted")):
            save(db, "series", version, dict(close=1, provider=provider, priceBasis=basis),
                 slot="1m:090000")
        save(db, "series", "private", dict(close=2, provider="A", priceBasis="raw",
             url="https://example.invalid/?PRIVATE"), slot="1m:090000", stamp=CUT)
    first = request(root, interval="1m", limit=1)
    assert first["chartNext"] == 1
    second = request(root, interval="1m", limit=1, chartOffset=first["chartNext"])
    assert {i["vintage"] for i in first["chart"] + second["chart"]} == {"other", "adjusted"}
    assert second["chartNext"] is None
    assert first["revisionIssues"] == second["revisionIssues"]
    assert first["revisionIssues"][0]["vintage"] == "private"


def test_cache_without_evaluator_fails_closed(root, monkeypatch):
    from mi_service import asof

    monkeypatch.setattr(asof, "find_spec", lambda name: None)
    with connect(root, write=True) as db, db:
        db.execute("CREATE TABLE indicator_materializations(id)")
        save(db, "series", "prior", {"close": 2, "priceBasis": "raw"}, d="2026-01-02", slot="1d")
    view = request(root)
    assert view["components"]["indicator"] == "evaluator_unavailable"
    assert not view["indicator"] and view["chart"] and not view["decisionEligible"]


def test_late_citations_omit_query_links_only():
    from mi_service.asof import editorial_summary, project
    for layout in (lambda s: [s], lambda s: {'items': [s]}, lambda s: s):
        source = dict(url='https://example.org/report?id=42', title='Document', date=D)
        body = dict(content=layout(dict(sources=[source])))
        with pytest.raises(ValueError):
            project(body)
        assert 'Document' in str(project(editorial_summary(body)))
        assert source == dict(title='Document', date=D)
        for bad in ('http://example.org/?id=42', 'https://example.org/?token=42',
                    'https://user@example.org/?id=42', 'https://example.org/?id=42#section'):
            source['url'] = bad
            with pytest.raises(ValueError):
                project(editorial_summary(body))
