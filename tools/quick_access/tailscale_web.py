"""Serve the read-only web UI on loopback. Never configure the tailnet or Quick Tunnel."""
import asyncio
from datetime import datetime
import json
import os
import subprocess

import httpx
import uvicorn

from .gateway import Gateway, STATE, TAIL_HOST, tail_ip, web_token
from .run import KST, probe, write

WEB_STATE = STATE.with_name("tailscale-web.json")


def identity(status):
    node = status["Self"]
    host = node["DNSName"].removesuffix(".")
    login = status["User"][str(node["UserID"])]["LoginName"]
    if (status["BackendState"] != "Running" or node["Online"] is not True
            or not TAIL_HOST.fullmatch(host) or not login or not login.isascii()):
        raise ValueError("Tailscale owner or host unavailable")
    ip = next(tail_ip(v) for v in node["TailscaleIPs"] if ":" not in v)
    return host, login, ip


def publish(host, ok):
    stamp = datetime.now(KST).isoformat(timespec="seconds")
    write(WEB_STATE, json.dumps({"at":stamp,"ok":ok,"host":host if ok else ""}))


async def serve(host, login, ip):
    async with (httpx.AsyncClient(trust_env=False, timeout=20) as upstream,
                httpx.AsyncClient(trust_env=False, timeout=7) as check):
        gateway = Gateway(host, web_token(), None, upstream, mode="tailscale", login=login)
        server = uvicorn.Server(uvicorn.Config(gateway, host="127.0.0.1", port=18798,
            proxy_headers=False, access_log=False, log_level="warning", ws="none",
            lifespan="off", limit_concurrency=32))
        serving = asyncio.create_task(server.serve())
        try:
            while not serving.done():
                ok = False
                if server.started:
                    try:
                        ok = (await probe(check, gateway, "/api/gui/v1/health", "GET", 401, ip=ip)
                              and await probe(check, gateway, "/mcp", "POST", 404, ip=ip))
                    except httpx.HTTPError:
                        pass
                    publish(host, ok)
                await asyncio.wait([serving], timeout=60 if ok else 10)
        finally:
            server.should_exit = True
            await serving


def main():
    os.umask(0o077)
    publish("", False)
    try:
        status = subprocess.check_output(["/usr/bin/tailscale","status","--json"], timeout=5)
        asyncio.run(serve(*identity(json.loads(status))))
    finally:
        publish("", False)


if __name__ == "__main__":
    main()
