"""Optional local TLS integration test using only the saved dashboard."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import sys
import time
from tempfile import TemporaryDirectory

import pytest

pytest.importorskip("mcp.server.fastmcp", minversion=None)
from mcp.client.streamable_http import streamable_http_client
from mcp import ClientSession
import httpx
from tools.status_mcp import server


def test_projection_and_token():
    assert server.projected([("api_key", "x"), ("access_token", "y"), ("cash", None)]) == {"cash": None}
    with pytest.raises(ValueError):
        server.application("weak")
    with pytest.raises(ValueError):
        asyncio.run(server.snapshot("010060&run=x", "live-status"))
    with pytest.raises(ValueError):
        asyncio.run(server.read("kis-account"))


@pytest.mark.skipif(os.getenv("PRISM_LOCAL_MCP_TEST") != "1", reason="Requires local private origin")
def test_local_mcp():
    with TemporaryDirectory() as directory:
        run_local(Path(directory))


def run_local(tmp_path):
    key, cert = map(str, (tmp_path / "key", tmp_path / "cert"))
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                    "-keyout", key, "-out", cert], check=True, stderr=subprocess.DEVNULL)
    token = secrets.token_urlsafe(32)
    tls = ssl.create_default_context(cafile=cert)
    url = f"https://127.0.0.1:{server.PORT}/mcp"
    env = dict(os.environ, PRISM_MCP_TOKEN=token, PRISM_MCP_KEY=key, PRISM_MCP_CERT=cert)
    if os.getenv("PRISM_TEST_KIS_READ") == "1":
        env.pop("PRISM_MCP_TOKEN")
        token = server.access_token()
    proc = subprocess.Popen([sys.executable, "-m", "tools.status_mcp.server"], env=env)
    try:
        with httpx.Client(verify=tls, trust_env=False) as client:
            deadline = time.monotonic() + 10
            while True:
                try:
                    response = client.post(url)
                    break
                except httpx.ConnectError:
                    if proc.poll() is not None or time.monotonic() > deadline:
                        raise
                    time.sleep(.1)
            assert response.status_code == 401
            assert client.post(url, headers={"Authorization": "Bearer wrong"}).status_code == 401
            client.headers["Authorization"] = "Bearer " + token
            assert client.post(url + "?token=test").status_code == 403
            assert client.post(url, headers={"Origin": "https://example.org"}).status_code == 403
            assert client.post(url.replace("/mcp", "/api/gui/v1/kis-account")).status_code == 403
            assert client.delete(url).status_code == 405
        asyncio.run(check_session(tls, url, token))
    finally:
        proc.terminate()
        proc.wait(timeout=5)


async def check_session(tls, url, token):
    async with httpx.AsyncClient(verify=tls, trust_env=False, headers={"Authorization": "Bearer " + token}) as client:
        async with streamable_http_client(url, http_client=client, terminate_on_close=False) as (rx, tx, _):
            async with ClientSession(rx, tx) as session:
                await session.initialize()
                tools = (await session.list_tools()).tools
                assert {t.name for t in tools} == {"watchlist", "health", "snapshot", "symbol_days", "real_account"}
                assert all(t.annotations.readOnlyHint for t in tools)
                assert (await session.call_tool("buy", {})).isError
                assert (await session.call_tool("snapshot", {"ticker":"010060", "view":"collect"})).isError

                async def get(name, **args):
                    response = await session.call_tool(name, args)
                    assert not response.isError
                    return response.structuredContent

                assert "rows" in (await get("health"))["data"]
                if os.getenv("PRISM_TEST_KIS_READ") == "1":
                    real = await get("real_account")
                    print("KIS", real["status"], real["completedAt"], real["missing"])
                    assert real["status"] == "OK"
                    assert real["balance"]["totalValue"] is not None
                    assert isinstance(real["positions"], list) and isinstance(real["ordersToday"], list)
                    assert all(k not in str(real).lower() for k in ("cano", "odno", "appsecret", "access_token", "acnt_prdt_cd"))
                    assert (await get("real_account"))["startedAt"] == real["startedAt"]
                items = (await get("watchlist"))["data"]["items"]
                assert items
                for item in items:
                    for view in server.View.__args__:
                        d = await get("snapshot", ticker=item["ticker"], view=view)
                        assert "data" in d or "jsonFragment" in d
                        print(item["ticker"], view, d.get("accountState", "-"))
                args = dict(ticker="010060", view="paper-policy")
                d = await get("snapshot", **args)
                if d.get("next"):
                    page = await get("snapshot", **args, offset=d["next"])
                    assert page["sha256"] == d["sha256"]
                assert (await get("snapshot", **args, section="absent"))["status"] == "MISSING"


def test_health_system_and_paging(monkeypatch):
    system = {"state": "warn", "groups": [{"id": "storage"}]}
    saved = {"rows": {"storage": {"detail": "x" * 13000}}, "system": system}

    async def fake_get(client, url, params):
        assert url.endswith("/api/gui/v1/health") and params is None
        return httpx.Response(200, json={**saved, "system": {**system, "access_token": "hidden"}})

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)
    tools = {t.name: t for t in asyncio.run(server.mcp.list_tools())}
    assert set(tools) == {"health", "watchlist", "snapshot", "symbol_days", "real_account"}
    assert all(t.annotations.readOnlyHint for t in tools.values())
    assert not tools["health"].inputSchema.get("required")
    assert asyncio.run(server.health())["data"] == saved
    assert asyncio.run(server.health(section="system"))["data"] == system
    assert asyncio.run(server.health(section="system.groups.0.id"))["data"] == "storage"
    assert asyncio.run(server.health(section="system.access_token"))["status"] == "MISSING"
    with pytest.raises(ValueError):
        asyncio.run(server.health(section="x" * 161))

    saved["rows"]["storage"]["detail"] = "x" * 80000
    first = asyncio.run(server.health())
    second = asyncio.run(server.health(offset=first["next"]))
    assert second["next"] is None
    encoded = first["jsonFragment"] + second["jsonFragment"]
    assert first["sha256"] == second["sha256"] == hashlib.sha256(encoded.encode()).hexdigest()
    assert json.loads(encoded) == saved
    saved["system"]["state"] = "unknown"
    assert asyncio.run(server.health(offset=first["next"]))["sha256"] != first["sha256"]


def test_live_run_uses_only_restricted_oci_board(monkeypatch):
    run = {"restricted": True, "status": {"state": "ok", "mode": "DRY_RUN"}}
    original = {"view": "live-status", "live": {"run": run, "items": ["unrelated"]}}
    board = original

    async def fake_get(client, url, params):
        assert url.endswith("/api/gui/v1/snapshot")
        if params == {"ticker": "010060", "view": "live-status"}:
            return httpx.Response(200, json={**params, "account": {"state": "mock"}})
        assert params == {"view": "live-status"}
        assert "sec-fetch-site" not in client.headers
        return httpx.Response(200, json=board)

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)

    def lookup(section="live.run", ticker="010060"):
        return asyncio.run(server.snapshot(ticker, "live-status", section))

    assert lookup("account")["data"] == {"state": "mock"}
    result = lookup()
    assert result["data"] == run and result["request"]["ticker"] == "010060"
    assert lookup("live.run.status.mode")["data"] == "DRY_RUN"
    assert lookup(ticker="005930")["status"] == "MISSING"
    for patch in ({"ticker": "005930"}, {"view": "live-policy"}, {"live": {}},
                  {"live": {"run": {"restricted": False}}}, {"live": {"run": {"restricted": 1}}}):
        board = {**original, **patch}
        assert lookup()["status"] == "MISSING"


def test_symbol_days(monkeypatch):
    days = [{"date": "2026-12-24", "plan": {"policy": "s1", "token": "no"}, "missing": ["kospi"]}]

    async def fake_get(client, url, params):
        assert url == "http://10.255.255.253:8283/api/gui/v1/symbol-days"
        return httpx.Response(200, json={"ticker": "005930", "limit": params["limit"], "days": days})

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)
    assert asyncio.run(server.symbol_days("005930", section="days.0.plan"))["data"] == {"policy": "s1"}
    assert asyncio.run(server.symbol_days("010060"))["reason"] == "identity"
    for args in (("5930",), ("005930", 0), ("005930", 251)):
        with pytest.raises(ValueError):
            asyncio.run(server.symbol_days(*args))


def test_saved_snapshot(monkeypatch):
    async def fake_get(client, url, params):
        assert url == "http://10.255.255.253:8283/api/gui/v1/snapshot"
        assert params == {"ticker": "005930", "view": "paper-policy"}
        return httpx.Response(200, json={**params, "watch": {"runs": [{"cash": 0, "secret": "no"}]},
                                         "text": "a" * 15000})

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)

    def lookup(section="", offset=0):
        return asyncio.run(server.snapshot("005930", "paper-policy", section, offset))

    assert lookup("watch.runs.0")["data"] == {"cash": 0}
    assert lookup("watch.runs.1")["status"] == "MISSING"
    first = lookup()
    last = lookup(offset=first["next"])
    assert first["sha256"] == last["sha256"] and last["next"] is None


def test_account_projection_and_limits(monkeypatch):
    from tools.status_mcp import account as a
    from types import SimpleNamespace
    from urllib.request import Request

    calls = []
    client = SimpleNamespace(ensure_token=lambda: None)

    def inquiry(client, api, tr, params):
        calls.append(tr)
        if tr == "TTTC8434R":
            return {"output1": [{"pdno": "000001", "prdt_name": "a", "hldg_qty": "2", "cano": "private"}],
                    "output2": [{"tot_evlu_amt": "100", "dnca_tot_amt": ""}]}
        return {"output1": [{"ord_dt": "20261221", "pdno": "000001", "odno": "private",
                             "tot_ccld_qty": "0", "sll_buy_dvsn_cd": "02"}]}

    monkeypatch.setattr(a.h, "kis", inquiry)
    data = a.collect(client, {}, "20261221")
    assert calls == ["TTTC8434R", "TTTC0081R"]
    assert "private" not in str(data)
    assert data["balance"]["deposit"] is None and data["positions"][0]["quantity"] == 2
    assert data["ordersToday"][0]["filled"] == 0
    assert a.collect(client, {}, "20261222")["ordersToday"] is None
    with pytest.raises(ValueError):
        client._opener(Request(a.BASE + "/uapi/domestic-stock/v1/trading/order-cash", data=b""), 1)


def test_real_account_continuation(monkeypatch):
    from tools.status_mcp import account as a
    from types import SimpleNamespace
    from urllib.request import Request

    flags = iter(["F", "D", "D"])
    client = SimpleNamespace(ensure_token=lambda: None)
    requests = []

    def send(req, timeout):
        requests.append(req.get_header("Tr_cont"))
        return SimpleNamespace(headers={"tr_cont": next(flags)})

    def inquiry(client, api, tr, params):
        client._opener(Request(a.BASE + "/uapi/domestic-stock/v1/" + api), 3)
        if tr == "TTTC0081R":
            return {"output1": []}
        return {"output1": [{"pdno": str(len(requests)), "prdt_name": "a", "hldg_qty": "1"}],
                "output2": [{"tot_evlu_amt": "10"}], "ctx_area_fk100": "a", "ctx_area_nk100": "b"}

    monkeypatch.setattr(a.h, "build_opener", lambda *args: SimpleNamespace(open=send))
    monkeypatch.setattr(a.h, "kis", inquiry)
    data = a.collect(client, {}, "20261221")
    assert requests == [None, "N", None]
    assert len(data["positions"]) == 2 and data["ordersToday"] == []
