"""Ask Luna on archived evidence and label its completion as retrospective."""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from swing_insight.agent_shadow import EFFORT, KST, MODEL, ShadowLog, _time
from swing_insight import luna_v3
from swing_insight.agent_v3 import PROMPT_VERSION, ROLE_ACTIONS, SYSTEM_PROMPT, pack


async def archive_opinion(snapshot: dict, client: Any, log: ShadowLog, latency_ms: int = 1000, rates: tuple[float, ...] | None = None,
                          source_arm: str = "S06") -> dict:
    if source_arm not in {"S06", "B03", "B04", "B05"}:
        raise ValueError("Invalid archive arm")
    now = datetime.now(timezone.utc)
    cutoff = _time(snapshot["asOf"])
    if not timedelta(0) < now - cutoff <= timedelta(days=365) or not 0 <= latency_ms <= 60_000:
        raise ValueError("Invalid archive cutoff or simulation latency")
    packed, evidence, memory = pack(snapshot, cutoff)
    if not evidence:
        raise ValueError("At least one eligible archived observation is required")
    role = packed["role"]
    identity = [MODEL, EFFORT, "archive", PROMPT_VERSION, source_arm, packed, latency_ms, rates]
    code = hashlib.sha256(json.dumps(identity, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    prior = log.claim(code, now.astimezone(KST).date().isoformat())
    if prior is not None:
        return prior
    iso = lambda dt: dt.isoformat(timespec="milliseconds")
    record = {"id": code, "ticker": packed["ticker"], "sourceArm": source_arm, "archiveReplay": True,
              "role": role, "trigger": packed["trigger"], "asOf": packed["asOf"],
              "requestedAt": packed["asOf"], "completedAt": iso(cutoff + timedelta(milliseconds=latency_ms)),
              "expiresAt": iso(cutoff + timedelta(minutes=30)), "simulatedLatencyMs": latency_ms,
              "model": MODEL, "effort": EFFORT, "usesMemory": bool(memory),
              "memoryIds": memory, "status": "ERROR", "apiCostKrw": None}
    record.update(await luna_v3.request(
        client, packed, evidence, ROLE_ACTIONS[role],
        SYSTEM_PROMPT + " This is a retrospective research replay. Use only the supplied evidence.",
        timeout=luna_v3.ARCHIVE_TIMEOUT, rates=rates,
    ))
    record["responseReceivedAt"] = iso(datetime.now(timezone.utc))
    log.complete(code, record)
    return record


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--log", required=True, type=Path)
    parser.add_argument("--latency-ms", type=int, default=1000)
    parser.add_argument("--source-arm", choices=("S06", "B03", "B04", "B05"), default="S06")
    parser.add_argument("--rates", type=float, nargs=4, metavar=("INPUT", "CACHED", "OUTPUT", "KRW_PER_USD"))
    args = parser.parse_args()
    try:
        rates = luna_v3.rates_argument(args.rates)
    except ValueError as error:
        parser.error(str(error))
    if not luna_v3.configured():
        print(json.dumps({"status": "NOT_CONFIGURED"}))
        return

    async def run() -> None:
        async with luna_v3.client() as client:
            result = await archive_opinion(json.loads(args.snapshot.read_text(encoding="utf-8")),
                                           client, ShadowLog(args.log), args.latency_ms, rates, args.source_arm)
            print(json.dumps(result, ensure_ascii=False))

    asyncio.run(run())


if __name__ == "__main__":
    main()
