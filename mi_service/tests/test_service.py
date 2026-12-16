import json
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.client import HTTPConnection
from threading import Barrier

import pytest

from mi_service.api import query
from mi_service.imports import ingest
from mi_service.providers import Job, normalize, request, update
from mi_service.store import connect, put

D = "2026-01-05"
T = D + "T08:00:00+09:00"
U = D + "T09:00:00+09:00"
NEXT = "2026-01-06T08:00:00+09:00"
ENTITY = "KR.010060"
REPORT = dict(ticker="010060", report_date=D, phase="late", collected_at=T,
              provider="fixture", sections=[dict(summary="example", sources=[dict(availableAt=U)])])
MACRO = dict(report_date=D, phase="reconstructed", captured_at=T, available_at=U,
             indicators=[dict(id="NASDAQCOM", source="FRED", value=1, observationDate="2026-01-02")],
             executive_summary=dict(items=[dict(text="example")]))
FRED = Job("fred", "NASDAQCOM", D)
BODY = dict(count=1, observations=[dict(date=D, value="1", realtime_start=D)])


@pytest.fixture
def writer(tmp_path):
    with connect(tmp_path / "data", init="fixture", write=True) as db:
        yield db


def test_daily_cutoff_and_versions(writer):
    assert ingest(writer, [REPORT, MACRO]) == 5
    assert not ingest(writer, [REPORT, MACRO])
    params = dict(entity=ENTITY, asOf=T)
    assert not query(writer, "today", params)["current"]
    params["asOf"] = U
    assert len(query(writer, "today", params)["current"]) == 4
    edit = dict(REPORT, collected_at=D + "T10:00:00+09:00",
                sections=[dict(summary="revision", sources=[{}])])
    ingest(writer, [edit])
    assert len(query(writer, "history", dict(params, kind="summary"))["items"]) == 1
    params["asOf"] = NEXT
    assert len(query(writer, "history", dict(params, kind="summary"))["items"]) == 2
    view = query(writer, "today", params)
    assert not view["current"] and len(view["previous"]) == 2
    assert view["previous"][1]["payload"]["content"][0]["summary"] == "revision"
    assert query(writer, "today", dict(params, limit=1))["previousNext"] == 1
    assert query(writer, "chart", dict(entity="FRED.NASDAQCOM", asOf=NEXT))["items"]


def test_provenance_and_priority(tmp_path):
    with connect(tmp_path / "archive", init="archive", write=True) as db:
        with pytest.raises(ValueError):
            ingest(db, [REPORT])
        for extra in (dict(snapshotId="x"), dict(synthetic=True), dict(sourceClass="fixture"),
                      dict(pit=True), dict(sealed=True), dict(intake_id="x")):
            with pytest.raises(ValueError):
                ingest(db, [dict(REPORT, provider="DAILY", **extra)], False)
        with db:
            for origin, stamp in [("observed", T), ("reconstructed", U)]:
                put(db, "series", ENTITY, D, "a", "one", origin, stamp, stamp, {}, "1d")
        assert query(db, "chart", dict(entity=ENTITY))["items"][0]["origin"] == "observed"
        with pytest.raises(sqlite3.IntegrityError):
            with db:
                put(db, "series", ENTITY, D, "a", "one", "observed", T, T, {"changed": True}, "1d")


def test_sessions(writer):
    obj = dict(ticker="010060", version=1, sessions=[[D, [
        ["090000", 2, 3, 1, 2, 10], ["090200", 2, 4, 2, 4, 2]]]])
    assert ingest(writer, obj) == 3
    assert ingest(writer, obj) == 0
    assert not query(writer, "chart", dict(entity=ENTITY, asOf=NEXT))["items"]
    assert len(query(writer, "chart", dict(entity=ENTITY, interval="1m"))["items"]) == 2
    daily = query(writer, "chart", dict(entity=ENTITY))["items"][0]
    assert daily["quality"] == "partial" and daily["payload"]["volume"] == 12
    delta = dict(obj, sessions=[[D, [["090100", 2, 3, 1, 2, 3]]]])
    assert ingest(writer, delta) == 2
    assert ingest(writer, obj) == 0
    assert query(writer, "chart", dict(entity=ENTITY))["items"][0]["payload"]["volume"] == 15
    obj["sessions"][0][1][0][2] = 0
    with pytest.raises(ValueError):
        ingest(writer, obj)


def run(db, jobs, fetch, **kw):
    return update(db, jobs, fetch, max_requests=10, budget=kw.pop("budget", 10),
                  costs={j.source: 1 for j in jobs}, **kw)


def test_resumption_and_budget(writer):
    jobs = [FRED, Job("fred", "NASDAQCOM", D, "correction")]
    calls = []

    def fetch(job, **limits):
        assert limits["timeout"] == 10
        calls.append(job)
        return 200, json.dumps(BODY).encode()

    assert run(writer, jobs, fetch, budget=1) == ["complete", "blocked"]
    assert run(writer, jobs, fetch) == ["complete", "complete"]
    assert calls == jobs
    assert writer.execute("SELECT count(*) FROM series").fetchone()[0] == 2


@pytest.mark.parametrize("code,reason", [(429, "quota"), (401, "auth"), (503, "upstream"),
                                         (200, "invalid_response"), (0, "timeout")])
def test_safe_error(writer, code, reason):
    def fail(*args, **kwargs):
        if not code:
            raise TimeoutError("private")
        return code, b"private"

    assert run(writer, [FRED], fail) == ["error"]
    items = query(writer, "receipts", {})["items"]
    assert items[0]["reason"] == reason and "private" not in str(items)


def test_ambiguous_dispatch(writer):
    def crash(*args, **kwargs):
        raise InterruptedErrorForTest()

    class InterruptedErrorForTest(Exception):
        pass

    with pytest.raises(InterruptedErrorForTest):
        run(writer, [FRED], crash)
    assert run(writer, [FRED], crash, retry=True) == ["claimed"]


def test_adapters():
    dart = Job("dart", ENTITY, D)
    search = Job("perplexity", "THEME.example", D)
    assert request(dart, "dummy", "00000000")[3]["bgn_de"] == "20260105"
    assert request(search, "dummy")[0] == "POST"
    assert request(FRED, "dummy")[3]["series_id"] == FRED.target
    assert normalize(dart, {"status": "013"})[-1] == {"filings": []}
    with pytest.raises(ValueError):
        normalize(dart, {"status": "000", "total_page": 2})
    assert normalize(search, {"results": [{"url": "https://example.org/?private", "title": "a"}]})[
        -1]["results"][0]["url"] == "https://example.org/"
    assert normalize(FRED, {"count": 0, "observations": []}) is None
    minute = Job("ohlcv", ENTITY, D, slot="1m:090000")
    assert normalize(minute, dict(entity=ENTITY, day=D, slot=minute.slot, provider="demo",
                                  ohlcv=[1, 1, 1, 1, 0]))[-1]["volume"] == 0


def cli(root, *args):
    return [sys.executable, "-m", "mi_service", "--root", str(root), *map(str, args)]


def command(*args):
    return subprocess.check_output(cli(*args), timeout=5, text=True)


@contextmanager
def service(root):
    process = subprocess.Popen(cli(root, "serve", "--port", 0), stdout=subprocess.PIPE, text=True)
    try:
        yield json.loads(process.stdout.readline())["port"]
    finally:
        process.kill()
        process.wait(timeout=4)
        process.stdout.close()


def http(port, path="status", method="GET", headers=None):
    client = HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        client.request(method, "/v1/" + path, headers=headers or {})
        response = client.getresponse()
        return response.status, json.loads(response.read())
    finally:
        client.close()


def test_real_cli_loopback(tmp_path):
    root = tmp_path / "data"
    command(root, "init")
    data = tmp_path / "input.json"
    data.write_text(json.dumps([REPORT]))
    with service(root) as port:
        assert not http(port)[1]["coverage"]
        command(root, "import", data)
        assert http(port, "today?entity=" + ENTITY + "&asOf=2026-01-06T00%3A00%3A00Z")[1]["previous"]
        data.write_text(json.dumps(dict(items=[dict(job=vars(FRED), code=200, body=BODY)],
                                        max_requests=1, costs={"fred": 1}, budget=1)))
        assert json.loads(command(root, "fixture-update", data)) == ["complete"]
        with connect(root, write=True) as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM stock")
            with pytest.raises(BlockingIOError):
                with connect(root, write=True):
                    pass
            barrier = Barrier(2)

            def read(_):
                barrier.wait(timeout=3)
                return http(port, "history?kind=stock&entity=" + ENTITY)

            with ThreadPoolExecutor(max_workers=2) as pool:
                a, b = pool.map(read, range(2))
            assert a[0] == b[0] == 200 and a[1]["items"] == b[1]["items"] and a[1]["items"]
            db.rollback()
        for method in ("POST", "PUT", "DELETE", "PATCH"):
            assert http(port, method=method)[0] == 405
        assert http(port, headers={"Host": "invalid"})[0] == 400
        for path in ("status?x=y", "history?kind=stock", "status?asOf=2026-01-01",
                     "chart?entity=x&limit=999", "today?entity=x&entity=y"):
            assert http(port, path)[0] == 400
    command(root, "backup", tmp_path / "copy")
    for path in (root, tmp_path / "copy"):
        with service(path) as port:
            assert len(http(port)[1]["coverage"]) == 4
            assert http(port, "chart?entity=FRED.NASDAQCOM")[1]["items"]


def test_cli_and_http_without_socket(tmp_path):
    """Exercise the HTTP parser even on runners which prohibit bind(2)."""
    from io import BytesIO
    from types import SimpleNamespace
    from mi_service.api import Handler

    root = tmp_path / "root"
    command(root, "init")
    data = tmp_path / "in.json"
    data.write_text(json.dumps([REPORT]))
    assert json.loads(command(root, "import", data)) == {"inserted": 2}
    data.write_text(json.dumps(dict(items=[dict(job=vars(FRED), code=200, body=BODY)],
                                    max_requests=1, costs={"fred": 1}, budget=1)))
    assert json.loads(command(root, "fixture-update", data)) == ["complete"]

    def handle(method, path):
        raw = f"{method} /v1/{path} HTTP/1.1\r\nHost: 127.0.0.1:1234\r\n\r\n"
        out = BytesIO()
        stream = SimpleNamespace(makefile=lambda *args: BytesIO(raw.encode()), sendall=out.write)
        Handler(stream, ("127.0.0.1", 1), SimpleNamespace(root=root, server_port=1234))
        head, body = out.getvalue().split(b"\r\n\r\n")
        return int(head.split()[1]), json.loads(body)

    with connect(root, write=True) as db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("DELETE FROM stock")
        with pytest.raises(BlockingIOError):
            with connect(root, write=True):
                pass
        barrier = Barrier(2)

        def read(_):
            barrier.wait(timeout=3)
            return handle("GET", "history?kind=stock&entity=" + ENTITY)

        with ThreadPoolExecutor(max_workers=2) as pool:
            a, b = pool.map(read, range(2))
        assert a[0] == b[0] == 200 and a[1]["items"] == b[1]["items"] and a[1]["items"]
        db.rollback()
    for method in ("POST", "PUT", "DELETE", "PATCH"):
        assert handle(method, "status")[0] == 405
    assert handle("GET", "today?entity=x&entity=y")[0] == 400
    assert handle("GET", "status?asOf=2026-01-01")[0] == 400
    assert handle("GET", "chart?entity=x&limit=999")[0] == 400
    assert len(handle("GET", "status")[1]["coverage"]) == 4
    assert handle("GET", "today?entity=" + ENTITY + "&asOf=2026-01-06T00%3A00%3A00Z")[1]["previous"]
    assert handle("GET", "chart?entity=FRED.NASDAQCOM")[1]["items"][0]["day"] == D
    command(root, "backup", tmp_path / "restored")
    with connect(tmp_path / "restored") as copy:
        assert query(copy, "chart", dict(entity="FRED.NASDAQCOM"))["items"]
        with pytest.raises(sqlite3.OperationalError):
            copy.execute("DELETE FROM series")


def test_kill_writer(tmp_path):
    root = tmp_path / "db"
    command(root, "init")
    code = """
from mi_service.store import connect
from mi_service.imports import ingest
import json,sys
with connect(sys.argv[1],write=True) as db:
    ingest(db,json.loads(sys.argv[2]))
    db.execute('BEGIN IMMEDIATE')
    db.execute('DELETE FROM stock')
    print('ready',flush=True)
    sys.stdin.read()
"""
    child = subprocess.Popen([sys.executable, "-c", code, str(root), json.dumps([REPORT])],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        assert child.stdout.readline().strip() == "ready"
    finally:
        child.kill()
        child.wait(timeout=4)
        child.stdout.close()
        child.stdin.close()
    with connect(root, write=True) as db:
        assert db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert db.execute("SELECT count(*) FROM stock").fetchone()[0] == 1


def test_https_contract_without_network(monkeypatch):
    from mi_service import providers
    calls = []

    class Fake:
        status = 200

        def __init__(self, host, timeout):
            assert timeout == 10
            calls.append(host)

        def request(self, method, path, *args):
            assert method == "GET" and "series_id=NASDAQCOM" in path

        def getresponse(self):
            return self

        def read(self, length):
            return json.dumps(BODY).encode()

        def close(self):
            calls.append("closed")

    monkeypatch.setattr(providers, "HTTPSConnection", Fake)
    fetch = providers.https_transport({"fred": "dummy"})
    assert fetch(FRED, timeout=10, max_bytes=262144)[0] == 200
    assert calls == ["api.stlouisfed.org", "closed"]


def test_skip_imported_and_fill_only_gap(writer):
    ingest(writer, dict(ticker="010060", version=1, sessions=[[D, [["090000", 1, 1, 1, 1, 0]]]]))
    jobs = [Job("ohlcv", ENTITY, D, slot="1m:" + t) for t in ("090000", "090100")]
    calls = []

    def fetch(job, **limits):
        calls.append(job)
        return 200, json.dumps(dict(entity=ENTITY, day=D, slot=job.slot,
                                    provider="test", ohlcv=[1, 1, 1, 1, 0])).encode()

    assert run(writer, jobs, fetch) == ["complete", "complete"]
    assert calls == jobs[1:]


def test_missing_retry_and_archive_boundaries(tmp_path):
    with connect(tmp_path / "archive", init="archive", write=True) as db:
        with pytest.raises(ValueError):
            ingest(db, [REPORT], False)
        ingest(db, [dict(REPORT, provider="DAILY"), MACRO], False)
        view = query(db, "today", dict(asOf=NEXT, entity=ENTITY))
        assert {x["origin"] for x in view["previous"]} == {"late", "reconstructed"}
        with pytest.raises(ValueError):
            run(db, [FRED], None)

    with connect(tmp_path / "fixture", init="fixture", write=True) as db:
        def missing(*args, **kwargs):
            return 200, b'{"count":0,"observations":[]}'

        assert run(db, [FRED], missing) == ["missing"]
        assert run(db, [FRED], None) == ["missing"]
        assert run(db, [FRED], lambda *a, **k: (200, json.dumps(BODY).encode()),
                   retry=True) == ["complete"]


def test_today_issues_and_corrections(writer, monkeypatch):
    from mi_service import providers
    from mi_service.store import instant
    monkeypatch.setattr(providers, "now", lambda: instant(U))
    params = dict(entity=ENTITY, asOf=U)
    assert run(writer, [FRED], lambda *a, **kw: (429, b"")) == ["error"]
    view = query(writer, "today", params)
    assert view["issues"][0]["reason"] == "quota"
    assert run(writer, [FRED], lambda *a, **kw: (200, json.dumps(BODY).encode()),
               retry=True) == ["complete"]
    view = query(writer, "today", params)
    assert not view["issues"]
    assert view["current"][0]["payload"]["series"] == "FRED.NASDAQCOM"
    assert not query(writer, "today", dict(params, currentOffset=1))["current"]


def test_reject_secret_and_newer_schema(tmp_path):
    root = tmp_path / "data"
    with connect(root, write=True, init="fixture") as db:
        source = dict(url="https://example.org/?api_key=dummy")
        with pytest.raises(ValueError):
            ingest(db, [REPORT, dict(REPORT, sections=[dict(sources=[source])])])
        assert db.execute("SELECT count(*) FROM stock").fetchone()[0] == 0
        db.execute("PRAGMA user_version=2")
    with pytest.raises(ValueError):
        with connect(root):
            pass


def test_precise_observation_cutoff(writer):
    point = dict(MACRO["indicators"][0], observationDate=D, observedAt=T)
    ingest(writer, [dict(MACRO, indicators=[point])])
    params = dict(entity="FRED.NASDAQCOM", asOf=T)
    assert not query(writer, "chart", params)["items"]
    params["asOf"] = U
    assert query(writer, "chart", params)["items"][0]["day"] == D
    assert len(query(writer, "today", dict(entity=ENTITY, asOf=U))["current"]) == 2
    assert query(writer, "history", dict(params, kind="series"))["items"][0]["day"] == D


def test_future_release_is_not_visible_in_early_snapshot(writer):
    point = dict(MACRO["indicators"][0], vintage="2026-01-07")
    ingest(writer, [dict(MACRO, indicators=[point])])
    assert not query(writer, "chart", dict(entity="FRED.NASDAQCOM", asOf=NEXT))["items"]
    assert not query(writer, "today", dict(entity=ENTITY, asOf=NEXT))["previous"]


def test_future_observation_cannot_enter_earlier_report(writer):
    point = dict(MACRO["indicators"][0], observationDate="2026-01-06", observedAt=T)
    with pytest.raises(ValueError):
        ingest(writer, [REPORT, dict(MACRO, indicators=[point])])
    assert not query(writer, "status", {})["coverage"]


def test_nested_restoration_and_missing_value(tmp_path):
    with connect(tmp_path / "archive", init="archive", write=True) as db:
        point = dict(MACRO["indicators"][0], availabilityBasis="reconstructed_close_history")
        ingest(db, [dict(MACRO, phase="late", indicators=[point])], False)
        params = dict(entity="FRED.NASDAQCOM")
        assert query(db, "chart", params)["items"][0]["origin"] == "reconstructed"
        invalid = dict(point, status="missing", observationDate="2026-01-03")
        ingest(db, [dict(MACRO, indicators=[invalid])], False)
        assert len(query(db, "chart", params)["items"]) == 1


def test_duplicate_session_is_atomic(writer):
    rows = [["090000", 1, 1, 1, 1, 1]]
    with pytest.raises(ValueError):
        ingest(writer, dict(ticker="010060", version=1, sessions=[[D, rows], [D, rows]]))
    assert not query(writer, "status", {})["coverage"]


@pytest.mark.parametrize("variant", ["duplicate", "missing_body", "duplicate_key", "bad_code"])
def test_cli_rejects_invalid_batch_before_claim(tmp_path, variant):
    root = tmp_path / "db"
    command(root, "init")
    first = dict(job=vars(FRED), code=200, body=BODY)
    second = dict(first, job=dict(vars(FRED), vintage="revision"))
    if variant == "duplicate":
        second = dict(first, body=dict(count=0, observations=[]))
    elif variant == "missing_body":
        del second["body"]
    elif variant == "bad_code":
        second["code"] = 200.0
    raw = json.dumps(dict(items=[first, second], max_requests=2, budget=2, costs={"fred": 1}))
    if variant == "duplicate_key":
        raw = '{"budget":0,' + raw[1:]
    path = tmp_path / "pass.json"
    path.write_text(raw)
    result = subprocess.run(cli(root, "fixture-update", path), capture_output=True, timeout=5)
    assert result.returncode != 0
    with connect(root) as db:
        assert not query(db, "receipts", {})["items"]
        assert not query(db, "status", {})["coverage"]


@pytest.mark.parametrize("field,value", [("limit", "1_0"), ("offset", " 1"),
                                         ("asOf", D + "T09:00:00+08:60")])
def test_invalid_read_arguments(writer, field, value):
    with pytest.raises(ValueError):
        query(writer, "chart", {"entity": ENTITY, field: value})


def test_bad_correction_retains_original(writer):
    def fetch(job, **kwargs):
        payload = BODY if job == FRED else dict(BODY, count=1.5)
        return 200, json.dumps(payload).encode()

    revision = Job("fred", "NASDAQCOM", D, "revision")
    assert run(writer, [FRED, revision], fetch) == ["complete", "error"]
    assert query(writer, "chart", dict(entity="FRED.NASDAQCOM"))["items"][0]["vintage"] == "initial"
    assert query(writer, "receipts", {})["items"][0]["reason"] == "invalid_response"


def test_budget_at_kst_midnight(writer, monkeypatch):
    from mi_service import providers
    from mi_service.store import instant
    monkeypatch.setattr(providers, "now", lambda: instant("2026-01-05T23:59:59.999999+09:00"))

    def fetch(*args, **kw):
        return 200, json.dumps(BODY).encode()

    assert run(writer, [FRED], fetch, budget=1) == ["complete"]
    monkeypatch.setattr(providers, "now", lambda: instant("2026-01-06T00:00:00+09:00"))
    revision = Job("fred", "NASDAQCOM", D, "revision")
    assert run(writer, [revision], fetch, budget=1) == ["complete"]
    assert run(writer, [Job("fred", "NASDAQCOM", D, "v3")], fetch, budget=1) == ["blocked"]


def test_minute_slot_must_have_elapsed(writer):
    with pytest.raises(ValueError):
        with writer:
            put(writer, "series", ENTITY, D, "ohlcv", "initial", "fixture", T, T,
                {"close": 1}, "1m:090000")
    assert not query(writer, "chart", dict(entity=ENTITY, asOf=T, interval="1m"))["items"]


@pytest.mark.parametrize("bad", [
    dict(value="1_0"),
    dict(value=".", date="2026-01-06"),
    dict(realtime_end="2026-01-04"),
])
def test_malformed_fred_revision(writer, bad):
    def fetch(job, **kwargs):
        observation = dict(BODY["observations"][0])
        if job != FRED:
            observation.update(bad)
        return 200, json.dumps(dict(count=1, observations=[observation])).encode()

    revision = Job("fred", "NASDAQCOM", D, "revision")
    assert run(writer, [FRED, revision], fetch) == ["complete", "error"]
    assert query(writer, "chart", dict(entity="FRED.NASDAQCOM"))["items"][0]["vintage"] == "initial"


def test_failed_daily_does_not_replace_valid_summary(writer):
    ingest(writer, [MACRO, dict(MACRO, status="error", captured_at=D + "T10:00:00+09:00")])
    params = dict(entity="GLOBAL", asOf=NEXT)
    rows = query(writer, "history", dict(params, kind="summary"))["items"]
    assert [r["quality"] for r in rows] == ["error", "complete"]
    assert query(writer, "today", params)["previous"][0]["id"] == rows[1]["id"]


def test_restored_source_does_not_upgrade_stock(tmp_path):
    with connect(tmp_path / "archive", init="archive", write=True) as db:
        section = dict(summary="example", sources=[dict(sourceClass="reconstructed")])
        ingest(db, [dict(REPORT, provider="DAILY", sections=[section])], False)
        rows = query(db, "today", dict(entity=ENTITY, asOf=NEXT))["previous"]
        assert rows[0]["origin"] == "reconstructed"


def test_duplicate_indicator_rollback(writer):
    point = MACRO["indicators"][0]
    with pytest.raises(ValueError):
        ingest(writer, [REPORT, dict(MACRO, indicators=[point, point])])
    assert not query(writer, "status", {})["coverage"]


def test_documented_cli_examples(tmp_path):
    import re
    from pathlib import Path

    doc = (Path(__file__).parents[1] / "README.md").read_text()
    minutes, daily, batch = re.findall(r"```json\n(.*?)\n```", doc, re.S)
    root = tmp_path / "db"
    command(root, "init")
    path = tmp_path / "example.json"
    for raw, action in [(minutes, "import"), (daily, "import"), (batch, "fixture-update")]:
        path.write_text(raw)
        result = json.loads(command(root, action, path))
        if action == "fixture-update":
            assert result == ["complete", "complete"]
    with connect(root) as db:
        assert query(db, "status", {})["coverage"]
        params = dict(entity=ENTITY, asOf="2026-01-06T00:00:00Z")
        assert {r["day"] for r in query(db, "today", params)["previous"]} == {D}
        assert query(db, "history", dict(params, kind="stock"))["items"][0]["day"] == D
        assert query(db, "chart", dict(entity=ENTITY, interval="1m"))["items"][0]["slot"] == "1m:090000"
        assert query(db, "chart", dict(entity=ENTITY))["items"][0]["quality"] == "complete"
        chart = query(db, "chart", dict(entity="FRED.NASDAQCOM", asOf=NEXT))
        assert [r["day"] for r in chart["items"]] == ["2026-01-02"]
