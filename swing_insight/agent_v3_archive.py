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
from swing_insight.agent_v3 import ROLE_ACTIONS, SYSTEM_PROMPT, pack


async def archive_opinion(snapshot: dict, client: Any, log: ShadowLog, latency_ms: int = 1000) -> dict:
    now = datetime.now(timezone.utc)
    cutoff = _time(snapshot["asOf"])
    if not timedelta(0) < now - cutoff <= timedelta(days=365) or not 0 <= latency_ms <= 60_000:
        raise ValueError("Invalid archive cutoff or simulation latency")
    packed, evidence, memory = pack(snapshot, cutoff)
    if not evidence:
        raise ValueError("At least one eligible archived observation is required")
    role = packed["role"]
    identity = [MODEL, EFFORT, "archive-v1", packed, latency_ms]
    code = hashlib.sha256(json.dumps(identity, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    prior = log.claim(code, now.astimezone(KST).date().isoformat())
    if prior is not None:
        return prior
    schema = {"type": "object", "additionalProperties": False, "required": ["action", "evidenceIds"],
              "properties": {"action": {"type": "string", "enum": list(ROLE_ACTIONS[role])},
                             "evidenceIds": {"type": "array", "items": {"type": "string"}}}}
    iso = lambda dt: dt.isoformat(timespec="milliseconds")
    record = {"id": code, "ticker": packed["ticker"], "sourceArm": "S06", "archiveReplay": True,
              "role": role, "trigger": packed["trigger"], "asOf": packed["asOf"],
              "requestedAt": packed["asOf"], "completedAt": iso(cutoff + timedelta(milliseconds=latency_ms)),
              "expiresAt": iso(cutoff + timedelta(minutes=30)), "simulatedLatencyMs": latency_ms,
              "model": MODEL, "effort": EFFORT, "usesMemory": bool(memory),
              "memoryIds": memory, "status": "ERROR", "apiCostKrw": None}
    try:
        response = await asyncio.wait_for(client.responses.create(
            model=MODEL, reasoning={"effort": EFFORT}, store=False, max_output_tokens=600,
            instructions=SYSTEM_PROMPT + " This is a retrospective research replay. Ignore facts recalled from after the supplied cutoff.",
            input=json.dumps(packed, ensure_ascii=False, allow_nan=False),
            text={"format": {"type": "json_schema", "name": "archive_opinion", "schema": schema, "strict": True}},
        ), timeout=25)
        if response.status == "completed":
            result = json.loads(response.output_text)
            cited = result["evidenceIds"]
            if (result["action"] in ROLE_ACTIONS[role] and isinstance(cited, list)
                    and len(cited) <= 12 and set(cited).issubset(evidence)):
                record.update(status="OBSERVED", action=result["action"], evidenceIds=cited)
    except TimeoutError:
        record["status"] = "TIMEOUT"
    except Exception:
        record["status"] = "ERROR"
    record["responseReceivedAt"] = iso(datetime.now(timezone.utc))
    log.complete(code, record)
    return record


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--log", required=True, type=Path)
    parser.add_argument("--latency-ms", type=int, default=1000)
    args = parser.parse_args()
    from openai import AsyncOpenAI

    async def run() -> None:
        async with AsyncOpenAI(max_retries=0) as client:
            result = await archive_opinion(json.loads(args.snapshot.read_text()), client, ShadowLog(args.log), args.latency_ms)
            print(json.dumps(result, ensure_ascii=False))

    asyncio.run(run())


if __name__ == "__main__":
    main()
