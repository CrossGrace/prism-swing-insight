"""Probe the structured Luna V3 request contract and emit only its status."""
import asyncio
import json

from swing_insight import luna_v3
from swing_insight.agent_v3 import ROLE_ACTIONS, SYSTEM_PROMPT


async def main():
    if not luna_v3.configured():
        return "NOT_CONFIGURED"
    fixture = {"role": "market", "trigger": "SESSION_OPEN", "regime": "MISSING",
               "marketBasis": "MISSING", "evidence": {}, "memories": []}
    async with luna_v3.client() as client:
        result = await luna_v3.request(client, fixture, set(), ROLE_ACTIONS["market"],
                                       SYSTEM_PROMPT, timeout=luna_v3.ARCHIVE_TIMEOUT)
    return "OK" if result["status"] == "OBSERVED" else result["failure"]


if __name__ == "__main__":
    status = asyncio.run(main())
    print(json.dumps(status))
    raise SystemExit(0 if status == "OK" else 1)
