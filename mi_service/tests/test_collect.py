"""Offline CLI replay. No transport or clock switches exist in the live CLI."""
import json
import os
import subprocess
import sys
from io import BytesIO
from types import SimpleNamespace

import pytest

from mi_service.api import Handler
from mi_service.store import connect

DAY = "2025-12-17"
CLOCK = DAY + "T08:50:01+09:00"
SESSION = dict(date=DAY, marketOpen=DAY+"T09:00:00+09:00",
               usSession="2025-12-16", usClose="2025-12-16T21:00:00Z")


def agent(target):
    fields = ("overnight", "events", "domestic") if target == "GLOBAL" else (
        "company", "markets", "sector", "policy")
    content = {k: dict(summary="fixture", source_ids=[1]) for k in fields}
    source = dict(id=1, title="fixture", url="https://example.invalid/source",
                  date="2025-12-15", published_at="2025-12-15T04:00:00Z")
    return dict(status="completed", output=[
        dict(type="search_results", results=[source]),
        dict(type="message", content=[dict(type="output_text", text=json.dumps(content))])])


def sample(at=CLOCK):
    from mi_service.imports import FRED
    rows = {k: dict(count=1, observations=[dict(date="2025-12-01" if k in ("CPIAUCSL", "UNRATE")
                                      else "2025-12-16", value="1", realtime_start="2025-12-16")])
            for k in FRED}
    rows.update({k: agent(k) for k in ("GLOBAL", "KR.010060")})
    return dict(at=at, sessions=[SESSION], responses=rows)


def two_days():
    data = sample("2025-12-17T11:37:00+09:00")
    prior = json.loads(json.dumps(data).replace("2025-12-16", "2025-12-15")
                       .replace("2025-12-17", "2025-12-16"))
    prior["at"] = data["at"]
    for obj in prior["responses"].values():
        if "observations" in obj:
            obj["observations"][0]["realtime_start"] = "2025-12-17"
    return prior, data


def run(root, data, *flags, ok=True):
    path = root.parent / "input.json"
    path.write_text(json.dumps(data))
    p = subprocess.run([sys.executable, "-B", "-m", "mi_service", "--root", root,
                        "collect", "--fixture", path, "--max-requests", "14",
                        "--budget", "40", "--agent-units", "10", *flags],
                       timeout=6, capture_output=True, env={"PATH": os.environ["PATH"]})
    assert p.returncode == (0 if ok else 1), p.stderr
    return json.loads(p.stdout) if p.stdout else None


@pytest.fixture
def root(tmp_path):
    with connect(tmp_path/"db", write=True, init="fixture"):
        pass
    return tmp_path/"db"


def read(root, route="today?entity=KR.010060", method="GET"):
    raw = f"{method} /v1/{route} HTTP/1.1\r\nHost: 127.0.0.1:1234\r\n\r\n"
    out = BytesIO()
    stream = SimpleNamespace(makefile=lambda *args: BytesIO(raw.encode()), sendall=out.write)
    Handler(stream, ("127.0.0.1", 1), SimpleNamespace(root=root, server_port=1234))
    headers, body = out.getvalue().split(b"\r\n\r\n", 1)
    assert int(headers.split()[1]) == (200 if method == "GET" else 405)
    return json.loads(body)


def test_cli_pair(root):
    assert read(root, "receipts")["items"] == []
    result = run(root, sample())
    assert result["status"] == "complete" and result["requests"] == 11
    assert run(root, sample())["requests"] == 0
    view = read(root, "today?entity=KR.010060&asOf=2025-12-17T00:01:00Z")
    assert not view["issues"]
    assert {r["kind"] for r in view["current"]} == {"stock", "market", "summary"}
    assert all(r["origin"] == "fixture" and r["source"] == "DAILY" for r in view["current"])
    assert read(root, "receipts", "POST")["error"]


@pytest.mark.parametrize("sessions,at,reason", [
    ([], CLOCK, "closed"), ([SESSION], DAY+"T08:49:59+09:00", "early"),
    (None, CLOCK, "calendar"), ([SESSION], DAY+"T09:00:00+09:00", "window_closed")])
def test_calendar(root, sessions, at, reason):
    early = reason in ("early", "closed")
    outcome = run(root, dict(sample(at), sessions=sessions), ok=early)
    assert outcome["reason"] == reason and not outcome["requests"]
    assert outcome["due_state"] == ("not_due" if early else "unknown" if not sessions else "due")
    assert not read(root, "history?entity=GLOBAL&kind=market")["items"]


@pytest.mark.parametrize("error,reason", [("timeout", "timeout"), (429, "quota"), (403, "auth"),
                                           (500, "upstream"), ({}, "invalid_response")])
def test_retry_only_failed(root, error, reason):
    data = sample()
    data["responses"]["KR.010060"] = error
    assert run(root, data, ok=False)["reason"] == reason
    assert not read(root, "history?entity=GLOBAL&kind=market")["items"]
    assert run(root, sample(), ok=False)["requests"] == 0
    assert run(root, sample(), "--retry")["requests"] == 1
    receipts = read(root, "receipts?limit=100")["items"]
    paid = [x for x in receipts if x["status"] == "claimed"]
    assert len(paid) == 12 and sum(x["units"] for x in paid) == 39
    assert receipts[1]["attempt"]["received_at"] and receipts[1]["attempt"]["response_sha256"]
    assert "payload" not in receipts[1]["attempt"]


def test_late_and_budget(root):
    data = sample(DAY+"T09:10:00+09:00")
    assert run(root, data, "--late", "--budget", "9", ok=False)["reason"] == "daily_limit"
    result = run(root, data, "--late")
    assert result["requests"] == 2 and result["reason"] == "late"
    assert read(root, "history?entity=KR.010060&kind=stock")["items"][0]["payload"]["phase"] == "late"


def test_invalid_and_future(root):
    data = sample()
    data["responses"]["GLOBAL"]["output"][0]["results"][0]["published_at"] = DAY+"T10:00:00Z"
    assert run(root, data, ok=False)["reason"] == "invalid_response"
    assert not read(root, "history?entity=KR.010060&kind=stock")["items"]


def test_archive_rejects_fixture(tmp_path):
    with connect(tmp_path/"archive", write=True, init="archive"):
        pass
    assert run(tmp_path/"archive", sample(), ok=False) is None
    assert read(tmp_path/"archive", "receipts")["items"] == []


def test_paired_rollback(root):
    with connect(root, write=True) as db:
        db.execute("""CREATE TRIGGER reject BEFORE INSERT ON stock BEGIN
            SELECT RAISE(ABORT,'no stock'); END""")
    assert run(root, sample(), ok=False)["reason"] == "pair_conflict"
    assert not read(root, "history?entity=GLOBAL&kind=market")["items"]
    with connect(root, write=True) as db:
        db.execute("DROP TRIGGER reject")
    assert run(root, sample())["requests"] == 0


def test_real_cli_collect_tcp(root):
    from mi_service.tests.test_service import service, http
    from concurrent.futures import ThreadPoolExecutor
    with service(root) as port:
        run(root, sample())
        with ThreadPoolExecutor(2) as pool:
            a, b = pool.map(lambda _: http(port, "history?entity=GLOBAL&kind=market"), range(2))
        assert a[0] == b[0] == 200 and a[1]["items"] == b[1]["items"] and a[1]["items"]
        assert http(port, "receipts", method="POST")[0] == 405
    with service(root) as port:
        assert http(port, "history?entity=KR.010060&kind=stock")[1]["items"]


def test_uncertain_claim_blocks_even_retry(root):
    data = sample()
    data["responses"]["KR.010060"] = "timeout"
    run(root, data, ok=False)
    with connect(root, write=True) as db, db:
        # Recreate a process death between committed reservation and response.
        db.execute("DELETE FROM daily_attempt_v1 WHERE seq >= 23")
        db.execute("DELETE FROM receipts WHERE seq >= 23")
    result = run(root, sample(), "--retry", ok=False)
    assert result["reason"] == "dispatch_uncertain" and result["requests"] == 0


def test_missing_fred(root):
    data = sample()
    data["responses"]["CPIAUCSL"]["observations"][0]["value"] = "."
    assert run(root, data, ok=False)["reason"] == "no_data"
    assert run(root, sample(), "--retry")["requests"] == 11


def test_cli_https_offline(tmp_path, monkeypatch, capsys):
    from urllib.parse import parse_qs, urlsplit
    from mi_service import collect, providers
    from mi_service.__main__ import main
    from mi_service.store import instant

    archive = tmp_path / "isolated"
    with connect(archive, write=True, init="archive"):
        pass
    calls = []
    responses = sample()["responses"]

    class Connection:
        status = 200

        def __init__(self, host, timeout):
            self.host = host
            assert timeout == (15 if host == "api.stlouisfed.org" else 90)

        def request(self, method, path, body=None, headers=None):
            if self.host == "api.stlouisfed.org":
                assert method == "GET" and urlsplit(path).path == "/fred/series/observations"
                params = parse_qs(urlsplit(path).query)
                assert params["api_key"] == ["test-fred-key"]
                assert params["observation_end"] == ["2025-12-16"]
                self.target = params["series_id"][0]
            else:
                assert self.host == "api.perplexity.ai" and method == "POST" and path == "/v1/agent"
                assert headers["Authorization"] == "Bearer test-agent-key"
                payload = json.loads(body)
                assert '{"summary":"","source_ids":[]}' in payload["input"]
                assert "through 2025-12-15 UTC" in payload["input"]
                assert payload["store"] is False and "test-fred-key" not in payload["input"]
                schema = payload["response_format"]["json_schema"]["schema"]
                self.target = "GLOBAL" if "overnight" in schema["required"] else "KR.010060"
                assert all(name + ":" in payload["input"] for name in schema["required"])
                if self.target == "KR.010060":
                    assert "solar and polysilicon supply chain" in payload["input"]
            calls.append(self.target)

        def getresponse(self):
            return self

        def read(self, size):
            assert size == 262145
            return json.dumps(responses[self.target]).encode()

        def close(self):
            pass

    monkeypatch.setattr(providers, "HTTPSConnection", Connection)
    monkeypatch.setattr(collect, "calendar", lambda date: [SESSION])
    monkeypatch.setattr(collect, "now", lambda: instant(CLOCK))
    monkeypatch.setattr(sys, "argv", ["mi_service", "--root", str(archive), "collect", "--live",
                                     "--max-requests", "11", "--agent-units", "10", "--budget", "29"])
    monkeypatch.delenv("FRED_API_KEY", raising=False)
    monkeypatch.delenv("PERPLEXITY_API_KEY", raising=False)
    with pytest.raises(SystemExit):
        main()
    assert not calls and json.loads(capsys.readouterr().out)["reason"] == "configuration"
    monkeypatch.setenv("FRED_API_KEY", "test-fred-key")
    monkeypatch.setenv("PERPLEXITY_API_KEY", "test-agent-key")
    main()
    assert json.loads(capsys.readouterr().out)["reason"] == "preopen"
    assert len(calls) == 11 and calls[-2:] == ["GLOBAL", "KR.010060"]
    view = read(archive, "today?entity=KR.010060&asOf=2025-12-17T00:01:00Z")
    assert len(view["current"]) == 4 and not view["issues"]
    assert {r["origin"] for r in view["current"]} == {"reconstructed"}
    assert len({r["vintage"] for r in view["current"]}) == 1
    assert read(archive, "status?asOf=2025-12-16T23:49:00Z")["daily"]["status"] == "no_run"
    assert read(archive, "status?asOf=2025-12-17T00:01:00Z")["daily"]["status"] == "complete"
    assert read(archive, "chart?entity=FRED.DGS10")["items"][0]["origin"] == "late"
    with connect(archive) as db:
        dump = "".join(db.iterdump())
    assert "test-agent-key" not in dump and "test-fred-key" not in dump


def test_historical_late_only(root):
    data = sample("2025-12-18T08:50:00+09:00")
    assert run(root, data, "--day", DAY, ok=False)["reason"] == "window_closed"
    assert run(root, data, "--day", DAY, "--late")["reason"] == "late"
    assert not read(root, "history?entity=GLOBAL&kind=market&asOf=2025-12-17T05:00:00Z")["items"]
    assert read(root, "history?entity=GLOBAL&kind=market")["items"][0]["day"] == DAY


def test_finish_after_cutoff(root, monkeypatch):
    from mi_service import collect
    from mi_service.store import instant
    clock = [instant(CLOCK)]
    replay = collect.replay

    def slow(data, job):
        if job.target == "KR.010060":
            clock[0] = instant(DAY+"T09:00:01+09:00")
        return replay(data, job)

    monkeypatch.setattr(collect, "replay", slow)
    args = SimpleNamespace(day=DAY, live=False, late=False, max_requests=11,
                           agent_units=10, budget=29, retry=False)
    with connect(root, write=True) as db:
        assert collect.run(db, args, sample(), lambda: clock[0])["reason"] == "cutoff_crossed"
        assert db.execute("SELECT count(*) FROM records").fetchone()[0] == 0
        args.late = True
        result = collect.run(db, args, sample(), lambda: clock[0])
        assert result["requests"] == 0 and result["reason"] == "late"


@pytest.mark.parametrize("stage", ["agent_status", "output_text", "section", "citation_id",
                                   "citation_url", "update_cutoff", "publication_cutoff"])
def test_global_rejection_stage(root, stage):
    data = json.loads(json.dumps(two_days()[0]).replace("2025-", "2026-"))
    body = data["responses"]["GLOBAL"]
    results, message = body["output"]
    link = results["results"][0]
    part = message["content"][0]
    if stage == "agent_status":
        body["status"] = "incomplete"
    elif stage == "output_text":
        part["text"] = "private-content"
    elif stage == "section":
        obj = json.loads(part["text"])
        obj["events"] = dict(summary="", source_ids=[])
        part["text"] = json.dumps(obj)
    elif stage == "citation_id":
        link["id"] = 2
    elif stage == "citation_url":
        link["url"] += "?private-content"
    elif stage == "update_cutoff":
        link["last_updated"] = "2026-12-16"
    else:
        link.pop("published_at")
        link["date"] = "2026-12-16"
    status = run(root, data, "--day", "2026-12-16", "--late", ok=False)
    receipts = read(root, "receipts?limit=100")["items"]
    assert len(receipts) == 22 and status["requests"] == 10
    assert receipts[0]["status"] == "incomplete" and receipts[1]["target"] == "GLOBAL"
    assert receipts[1]["attempt"]["http_status"] == 200 and receipts[1]["attempt"]["response_sha256"]
    if stage in ("section", "update_cutoff", "publication_cutoff", "citation_url"):
        assert status["validation_stage"] == "section_coverage"
        assert status["reason"] == ("partial_sections" if stage == "section" else "invalid_response")
        assert receipts[1]["status"] == "missing"
    else:
        assert status["reason"] == "invalid_response"
        assert receipts[1]["reason"] == "invalid_response:" + stage
        assert status["validation_stage"] == stage
    assert "private-content" not in json.dumps([receipts, status])
    assert not read(root, "history?entity=GLOBAL&kind=market")["items"]
