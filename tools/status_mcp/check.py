"""Authenticated loopback smoke. No account or external AI calls."""
import argparse
import asyncio
from pathlib import Path
import ssl

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from tools.status_mcp.server import PORT, access_token, monitor_token


async def probe(client, url, token, monitor_only):
    if (await client.post(url)).status_code != 401:
        return False
    client.headers["Authorization"] = "Bearer " + token
    expected = {"monitor"} if monitor_only else {"health", "watchlist", "snapshot", "symbol_days", "real_account"}
    async with streamable_http_client(url, http_client=client, terminate_on_close=False) as (rx, tx, _):
        async with ClientSession(rx, tx) as session:
            await session.initialize()
            tools = (await session.list_tools()).tools
            if {t.name for t in tools} != expected or not all(t.annotations and t.annotations.readOnlyHint for t in tools):
                return False
            result = await session.call_tool("monitor" if monitor_only else "watchlist", {})
            if result.isError:
                return False
            response = result.structuredContent or {}
            if monitor_only:
                return response.get("status") in ("OK", "PROBLEM") and type(response.get("ageSeconds")) is int
            data = response.get("data")
            return isinstance(data, dict) and isinstance(data.get("items"), list)


async def check(monitor_only=False):
    token = monitor_token() if monitor_only else access_token()
    if not token:
        return False
    tls = ssl.create_default_context(cafile=str(Path.home()/".config/prism-status-mcp/server.crt"))
    url = f"https://127.0.0.1:{PORT}/mcp"
    async with httpx.AsyncClient(verify=tls, trust_env=False, timeout=4) as client:
        return await probe(client, url, token, monitor_only)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--monitor", action="store_true", help="Check only the limited monitor token")
    args = parser.parse_args()
    try:
        passed = asyncio.run(check(args.monitor))
    except Exception:
        passed = False
    raise SystemExit(0 if passed else 1)
