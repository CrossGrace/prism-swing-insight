"""Exercise the private collector and the public projection without remote calls."""
import json

import pytest

from mi_service.store import connect
from mi_service.tests.test_collect import DAY, read, root, run, sample

FLAGS = ("--summary-units", "5")
PATH = "ai-summaries?day=" + DAY
FIELDS = ("overnight", "events", "domestic", "company", "markets", "sector", "policy")


def response(**changes):
    obj = {key: dict(text="요약입니다.", evidenceId=key) for key in FIELDS}
    obj.update(changes)
    return dict(status="completed", model="fixture-luna", reasoning=dict(effort="max"),
                output=[dict(type="message", content=[dict(type="output_text", text=json.dumps(obj))])])


def raw(root):
    with connect(root) as db:
        return [tuple(r) for r in db.execute("SELECT * FROM records ORDER BY id")]


def test_collect_summary(root):
    data = sample()
    assert run(root, data)["status"] == "complete"
    before = raw(root)
    assert before and not read(root, PATH)["items"]
    data["at"] = "2025-12-18T08:00:00+09:00"
    data["luna"] = response()
    result = run(root, data, *FLAGS, "--day", DAY)
    assert result["requests"] == 1 and result["summary"]["status"] == "complete"
    data["luna"] = "timeout"
    assert run(root, data, *FLAGS, "--day", DAY, "--retry")["requests"] == 0
    assert raw(root) == before
    item, = read(root, PATH)["items"]
    assert item["model"] == "fixture-luna" and item["promptVersion"] and item["effort"] == "max"
    assert item["day"] == DAY and item["created"] <= item["available"]
    assert not item["decisionEligible"] and not item["pit"]
    assert set(item["payload"]) == set(FIELDS) and len(item["evidenceIds"]) == 4
    assert item["inputDigest"] == result["summary"]["inputDigest"]
    assert not read(root, PATH + "&asOf=2025-12-17T00:01:00Z")["items"]
    assert read(root, "ai-summaries?from="+DAY+"&to="+DAY)["items"] == [item]


def test_real_cli_luna(root):
    from mi_service.tests.test_service import service, http
    with service(root) as port:
        assert http(port, PATH)[1]["items"] == []
        run(root, dict(sample(), luna=response()), *FLAGS)
        status, body = http(port, PATH)
        assert status == 200 and len(body["items"]) == 1
        assert http(port, PATH, method="POST")[0] == 405


@pytest.mark.parametrize("outcome,reason", [
    (response(policy=dict(text="invalid", evidenceId="sector")), "invalid_response"),
    (response(events=None), "invalid_response"),
    (dict(response(), model="fallback"), "invalid_response"),
    (dict(response(), reasoning={"effort": "low"}), "invalid_response"),
    (dict(response(), padding="a"*65536), "invalid_response"),
    (dict(response(), status="incomplete"), "invalid_response"),
    (503, "http_503"), ("timeout", "dispatch_uncertain"),
])
def test_model_failure_keeps_pair(root, outcome, reason):
    data = dict(sample(), luna=outcome)
    out = run(root, data, *FLAGS, ok=False)
    assert out["status"] == "complete" and out["requests"] == 12
    assert out["summary"]["reason"] == reason
    before = raw(root)
    assert before and not read(root, PATH)["items"]
    assert run(root, dict(data, luna=response()), *FLAGS, "--retry", ok=False)["requests"] == 0
    assert run(root, data)["requests"] == 0 and raw(root) == before
    receipts = [r for r in read(root, "receipts")["items"] if r["source"] == "luna.v1"]
    assert [r["status"] for r in receipts] == ["error", "claimed"]


def test_missing_no_prose(root):
    data = dict(sample(), luna=response())
    data["responses"]["KR.010060"] = 500
    result = run(root, data, *FLAGS, ok=False)
    assert result["status"] == "incomplete" and "summary" not in result
    assert not raw(root) and not read(root, PATH)["items"]
    assert not any(r["source"] == "luna.v1" for r in read(root, "receipts")["items"])


def test_budget_then_crash(root):
    data = dict(sample(), luna=response())
    for flag, limit in [("--max-requests", "11"), ("--budget", "33")]:
        out = run(root, data, *FLAGS, flag, limit, ok=False)
        assert out["summary"]["reason"] == "daily_limit" and out["status"] == "complete"
    assert run(root, data, *FLAGS)["requests"] == 1
    with connect(root, write=True) as db, db:
        # Simulate a crash after the committed reservation but before the final transaction.
        db.execute("DELETE FROM ai_summary_v1")
        db.execute("DELETE FROM receipts WHERE source='luna.v1' AND status='complete'")
    out = run(root, data, *FLAGS, "--retry", ok=False)
    assert out["summary"]["reason"] == "dispatch_uncertain" and out["requests"] == 0
    assert not read(root, PATH)["items"]


def test_revised_pair_history(root):
    from mi_service.collect import write_pair
    from mi_service.store import decode, encode, instant
    data = dict(sample(), luna=response())
    first = run(root, data, *FLAGS)["summary"]
    stamp = instant(DAY+"T10:00:00+09:00")
    # Append a second validated pair through the writer, without opening a correction CLI.
    with connect(root, write=True) as db, db:
        rows = db.execute("""SELECT * FROM receipts JOIN daily_attempt_v1 USING(seq)
                           WHERE status='complete' AND source='daily.v1' ORDER BY seq""").fetchall()
        payloads, received = {}, {}
        for row in rows:
            target = row["target"]
            if target not in ("GLOBAL", "pair"):
                continue
            payload = None
            if target == "GLOBAL":
                payload = decode(row["payload"])
                payload[0]["text"] = "수정된 자료입니다."
            seq = db.execute("""INSERT INTO receipts(job,source,target,day,vintage,at,status,reason,units)
                VALUES (?,?,?,?,?,?,?,?,?)""", (row["job"], "daily.v1", target, DAY, "revision", stamp,
                "complete", "late" if not payload else "accepted", 0)).lastrowid
            db.execute("INSERT INTO daily_attempt_v1(seq,payload,received_at) VALUES (?,?,?)",
                       (seq, encode(payload) if payload else None, stamp))
        for row in db.execute("""SELECT target,payload,received_at FROM receipts JOIN daily_attempt_v1
                               USING(seq) WHERE payload IS NOT NULL ORDER BY seq"""):
            payloads[row["target"]] = decode(row["payload"])
            received[row["target"]] = row["received_at"]
        write_pair(db, DAY, "late", payloads, received, True, stamp)
    data["at"] = stamp
    out = run(root, data, *FLAGS)
    assert out["requests"] == 1 and out["summary"]["inputDigest"] != first["inputDigest"]
    newest, original = read(root, PATH)["items"]
    assert newest["late"] and not newest["decisionEligible"] and not original["late"]
    assert original["inputDigest"] == first["inputDigest"]
    assert read(root, PATH+"&asOf=2025-12-17T00:59:59Z")["items"] == [original]
    assert read(root, PATH+"&limit=1")["itemsNext"] == 1
    assert read(root, PATH+"&limit=1&offset=1")["items"] == [original]


def test_archive_model_opt_in_offline(tmp_path, monkeypatch, capsys):
    import sys
    from mi_service import collect, luna
    from mi_service.__main__ import main
    from mi_service.store import encode, instant
    from mi_service.tests.test_collect import SESSION

    archive = tmp_path/"isolated"
    with connect(archive, write=True, init="archive"):
        pass
    data = sample()
    calls = []

    def offline(job, context, fixture, keys):
        return collect.replay(data, job)

    class Local:
        status = 200

        def __init__(self, host, timeout):
            assert host == "api.openai.com" and timeout == 45

        def request(self, method, path, raw, headers):
            assert method == "POST" and path == "/v1/responses"
            assert headers["Authorization"] == "Bearer test-only-openai"
            body = json.loads(raw)
            assert body["model"] == "gpt-6-luna" and body["reasoning"] == {"effort": "max"}
            assert body["store"] is False and body["max_output_tokens"] == 2400
            assert not any(value in raw for value in (b"test-only", b"https://"))
            evidence = json.loads(body["input"])
            assert set(evidence["sections"]) == set(FIELDS)
            assert evidence["phase"] == "late" and not evidence["indicators"]
            calls.append(path)

        def getresponse(self):
            return self

        def read(self, size):
            assert size == 65537
            return encode(dict(response(), model="gpt-6-luna")).encode()

        def close(self):
            pass

    monkeypatch.setattr(collect, "fetch", offline)
    monkeypatch.setattr(luna, "HTTPSConnection", Local)
    monkeypatch.setattr(collect, "calendar", lambda date: [SESSION])
    stamp = instant("2025-12-18T12:00:00+09:00")
    monkeypatch.setattr(collect, "now", lambda: stamp)
    for key in ("FRED_API_KEY", "PERPLEXITY_API_KEY", "OPENAI_API_KEY"):
        monkeypatch.setenv(key, "test-only-" + key.split("_")[0].lower())
    monkeypatch.setattr(sys, "argv", ["mi_service", "--root", str(archive), "collect", "--live",
                                     "--max-requests", "12", "--agent-units", "10", "--budget", "34",
                                     "--day", DAY, "--late", *FLAGS])
    for name in ("", "Luna 6 Max"):
        monkeypatch.setenv("PRISM_MI_LUNA_MODEL", name)
        with pytest.raises(SystemExit):
            main()
        out = json.loads(capsys.readouterr().out)
        assert out["status"] == "complete" and out["summary"]["reason"] == "model_config"
        assert not calls
    before = raw(archive)
    monkeypatch.setenv("PRISM_MI_LUNA_MODEL", "gpt-6-luna")
    main()
    assert json.loads(capsys.readouterr().out)["requests"] == 1
    main()
    assert json.loads(capsys.readouterr().out)["requests"] == 0
    assert raw(archive) == before and len(calls) == 1
    assert not read(archive, PATH+"&asOf=2025-12-17T14:59:59Z")["items"]
    item, = read(archive, PATH)["items"]
    assert item["origin"] == "late" and item["created"] == item["available"] == stamp
    assert item["late"] and not item["decisionEligible"] and len(calls) == 1


def test_failed_summary_insert_keeps_claim_and_raw(root):
    data = dict(sample(), luna=response())
    run(root, data)
    before = raw(root)
    with connect(root, write=True) as db, db:
        db.execute("CREATE TABLE ai_summary_v1 (bad TEXT)")
    out = run(root, data, *FLAGS, ok=False)
    assert out["status"] == "complete" and out["summary"]["reason"] == "summary_storage"
    assert out["requests"] is None and before == raw(root)
    assert run(root, data, *FLAGS, ok=False)["summary"]["reason"] == "dispatch_uncertain"


def test_luna_releases_writer_during_dispatch(root, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from types import SimpleNamespace
    from mi_service import collect, luna

    data = dict(sample(), luna=response())
    run(root, data)
    before = raw(root)
    args = SimpleNamespace(root=root, live=False, fixture=root.parent / "input.json",
                           max_requests=14, budget=40, agent_units=10, summary_units=5, day=DAY)
    entered, resume = Event(), Event()
    dispatch = luna.dispatch
    calls = []

    def delayed(*params):
        calls.append(1)
        entered.set()
        assert resume.wait(6)
        return dispatch(*params)

    monkeypatch.setattr(luna, "dispatch", delayed)
    with ThreadPoolExecutor(1) as worker:
        future = worker.submit(collect.collect, args)
        try:
            assert entered.wait(3)
            with connect(root, write=True) as db, db:
                db.execute("BEGIN IMMEDIATE")
                assert db.execute("SELECT status FROM receipts WHERE source='luna.v1'").fetchone()[0] == "claimed"
            duplicate = run(root, data, *FLAGS, "--retry", ok=False)
            assert duplicate["requests"] == 0 and duplicate["summary"]["reason"] == "dispatch_uncertain"
            assert not read(root, PATH)["items"]
        finally:
            resume.set()
        result = future.result(timeout=3)
    assert calls == [1] and result["summary"]["status"] == "complete"
    assert raw(root) == before and run(root, data, *FLAGS)["requests"] == 0
    item, = read(root, PATH)["items"]
    assert item["inputDigest"] == result["summary"]["inputDigest"]
    assert item["available"] >= item["created"] and not item["decisionEligible"]
