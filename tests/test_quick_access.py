"""No real tunnel, network, secrets, or account calls."""
import asyncio
import secrets

import pytest

pytest.importorskip("mcp.server.fastmcp")
import httpx
from tools.quick_access.gateway import Gateway


def test_read_only_and_separate_tokens():
    asyncio.run(exercise())


async def exercise():
    web, bearer = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    host = "example.trycloudflare.com"
    origin = "https://" + host
    calls = []

    def upstream(req):
        calls.append((req.method, req.url.host, req.url.path))
        assert "cookie" not in req.headers and "x-prism-owner" not in req.headers
        if req.url.path != "/mcp":
            assert "authorization" not in req.headers
        return httpx.Response(200, json={"response": "ok"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
        with pytest.raises(ValueError):
            Gateway(host,web,web,client)
        app = Gateway(host,web,bearer,client)
        headers = {"X-Forwarded-Proto":"https", "CF-Connecting-IP":"192.0.2.1"}
        async with httpx.AsyncClient(base_url=origin,headers=headers,transport=httpx.ASGITransport(app)) as c:
            assert (await c.get("/",headers={"host":"example.com"})).status_code == 403
            assert (await c.get("/",headers={"X-Forwarded-Proto":"http"})).status_code == 403
            assert (await c.get("/api/gui/v1/watchlist")).status_code == 401
            assert (await c.get("/?token=example")).status_code == 400
            assert (await c.post("/login",data={"token":web})).status_code == 403
            same = {"Origin":origin}
            assert (await c.post("/login",headers=same,data={"token":bearer})).status_code == 401
            res = await c.post("/login",headers=same,data={"token":web})
            assert res.status_code == 303
            assert res.headers["referrer-policy"] == "same-origin"
            assert all(s in res.headers["set-cookie"].lower() for s in ("secure","httponly","samesite=strict","__host-"))
            assert (await c.post("/mcp")).status_code == 401
            assert (await c.post("/mcp",headers={"authorization":"Bearer "+web})).status_code == 401
            for path in ("live-policy", "kis-account", "paper-policy", "collection/run"):
                assert (await c.post("/api/gui/v1/"+path)).status_code == 405
            auth = {"authorization":"Bearer "+bearer}
            for name in ("buy","sell","cancel","amend","collect","set_policy"):
                call = dict(jsonrpc="2.0",method="tools/call",params=dict(name=name))
                assert (await c.post("/mcp", headers=auth,json=call)).status_code == 403
            assert (await c.post("/mcp",headers=auth,json=[call])).status_code == 403
            assert not calls
            assert (await c.get("/api/gui/v1/health")).status_code == 200
            assert (await c.get("/api/gui/v1/snapshot?view=live-status",headers={"X-Prism-Owner":"1"})).status_code == 200
            call["params"]["name"] = "health"
            assert (await c.post("/mcp",headers=auth,json=call)).status_code == 200
            assert calls == [("GET","10.255.255.253","/api/gui/v1/health"),
                ("GET","10.255.255.253","/api/gui/v1/snapshot"),("POST","127.0.0.1","/mcp")]
            assert (await c.post("/logout",headers=same)).status_code == 303
            assert (await c.get("/api/gui/v1/health")).status_code == 401
            for _ in range(10):
                r = await c.post("/login",headers=same,data={"token":"wrong"})
            assert r.status_code == 429
