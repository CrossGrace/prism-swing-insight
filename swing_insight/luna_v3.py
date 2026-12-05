"""Shared Responses API contract for live and retrospective Swing V3 opinions."""
from __future__ import annotations

import asyncio
import json
import os

from swing_insight.agent_shadow import EFFORT, MODEL, estimate_cost

OUTPUT_TOKENS = 8192
LIVE_TIMEOUT = 24
ARCHIVE_TIMEOUT = 90


def configured() -> bool:
    return bool(os.environ.get("OPENAI_API_KEY", "").strip())


def client():
    from openai import AsyncOpenAI

    return AsyncOpenAI(api_key=os.environ["OPENAI_API_KEY"].strip(), max_retries=0)


def rates_argument(value: list[float] | None) -> tuple[float, ...] | None:
    import math

    if value is not None and (len(value) != 4 or not all(math.isfinite(rate) and rate > 0 for rate in value)):
        raise ValueError("Provide four positive rates: input, cached input, output and KRW per USD.")
    return tuple(value) if value is not None else None


async def request(client, packed, evidence_ids, actions, instructions, *, timeout, rates=None):
    schema = {"type": "object", "additionalProperties": False, "required": ["action", "evidenceIds"],
              "properties": {"action": {"type": "string", "enum": list(actions)},
                             "evidenceIds": {"type": "array", "items": {"type": "string"}}}}
    result = {"status": "ERROR", "apiCostKrw": None}
    try:
        response = await asyncio.wait_for(client.responses.create(
            model=MODEL, reasoning={"effort": EFFORT}, instructions=instructions,
            input=json.dumps(packed, ensure_ascii=False, allow_nan=False), store=False,
            max_output_tokens=OUTPUT_TOKENS,
            text={"format": {"type": "json_schema", "name": "swing_v3_opinion", "strict": True,
                             "schema": schema}},
        ), timeout=timeout)
    except TimeoutError:
        return {**result, "status": "TIMEOUT", "failure": "RESPONSE_DEADLINE"}
    except Exception as error:
        code = getattr(error, "status_code", None)
        return {**result, "failure": f"HTTP_{code}" if isinstance(code, int) else "PROVIDER_UNAVAILABLE"}

    usage = getattr(response, "usage", None)
    result["usage"] = {"input_tokens": getattr(usage, "input_tokens", None),
                       "output_tokens": getattr(usage, "output_tokens", None),
                       "cached_input_tokens": getattr(getattr(usage, "input_tokens_details", None), "cached_tokens", None)}
    if rates is not None:
        usd = estimate_cost(result["usage"], rates[:3])
        if usd is not None:
            result["apiCostKrw"] = usd * rates[3]
    if response.status != "completed":
        reason = getattr(getattr(response, "incomplete_details", None), "reason", None)
        return {**result, "failure": "OUTPUT_TOKEN_LIMIT" if reason == "max_output_tokens" else "INCOMPLETE_RESPONSE"}
    if not getattr(response, "output_text", None):
        return {**result, "failure": "EMPTY_OR_REFUSED_RESPONSE"}
    try:
        opinion = json.loads(response.output_text)
        cited = opinion["evidenceIds"]
        if (opinion["action"] not in actions or not isinstance(cited, list) or len(cited) > 12
                or not all(isinstance(item, str) and item in evidence_ids for item in cited)):
            raise ValueError("Invalid opinion")
    except (TypeError, KeyError, ValueError):
        return {**result, "failure": "INVALID_OPINION"}
    return {**result, "status": "OBSERVED", "action": opinion["action"], "evidenceIds": cited}
