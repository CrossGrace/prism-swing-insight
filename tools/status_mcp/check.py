"""Authenticated loopback smoke. No account or external AI calls."""
import asyncio
from pathlib import Path
import ssl

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from tools.status_mcp.server import PORT, access_token


async def check():
    tls = ssl.create_default_context(cafile=str(Path.home()/".config/prism-status-mcp/server.crt"))
    url = f"https://127.0.0.1:{PORT}/mcp"
    async with httpx.AsyncClient(verify=tls, trust_env=False, timeout=4) as client:
        if (await client.post(url)).status_code != 401:
            return False
        client.headers["Authorization"] = "Bearer " + access_token()
        async with streamable_http_client(url, http_client=client, terminate_on_close=False) as (rx, tx, _):
            async with ClientSession(rx, tx) as session:
                await session.initialize()
                tools = (await session.list_tools()).tools
                if {t.name for t in tools} != {"health", "watchlist", "snapshot", "real_account"}:
                    return False
                if not all(t.annotations and t.annotations.readOnlyHint for t in tools):
                    return False
                result = await session.call_tool("watchlist", {})
                data = (result.structuredContent or {}).get("data")
                return not result.isError and isinstance(data, dict) and isinstance(data.get("items"), list)


if __name__ == "__main__":
    try:
        passed = asyncio.run(check())
    except Exception:
        passed = False
    raise SystemExit(0 if passed else 1)
