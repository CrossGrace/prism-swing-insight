"""Optional local TLS integration test using only the saved dashboard."""
import asyncio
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
    proc = subprocess.Popen([sys.executable, str(Path(server.__file__))], env=env)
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
                assert {t.name for t in tools} == {"watchlist", "health", "snapshot"}
                assert all(t.annotations.readOnlyHint for t in tools)
                assert (await session.call_tool("buy", {})).isError
                assert (await session.call_tool("snapshot", {"ticker":"010060", "view":"collect"})).isError

                async def get(name, **args):
                    response = await session.call_tool(name, args)
                    assert not response.isError
                    return response.structuredContent

                assert "rows" in (await get("health"))["data"]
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
