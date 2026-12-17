"""Perplexity Agent HTTP envelopes, synthetic transport only."""
import json

import pytest

from mi_service.tests.test_collect import read, root, run, sample


def test_agent_structured_message(root):
    data = sample()
    for target in ("GLOBAL", "KR.010060"):
        body = data["responses"][target]
        body.update(object="response", error=None)
        body["output"][1].update(role="assistant", status="completed")
    assert run(root, data)["status"] == "complete"
    assert len(read(root, "history?kind=summary&entity=GLOBAL")["items"]) == 1


@pytest.mark.parametrize("stage", [
    "message_status", "message_role", "message_count", "message_part",
    "output_block_type", "search_id_type", "response_error", "output_text_only",
])
def test_reject_ambiguous_envelope(root, stage):
    data = sample()
    body = data["responses"]["GLOBAL"]
    search, message = body["output"]
    body["output_text"] = message["content"][0]["text"]
    if stage == "message_status":
        message["status"] = "incomplete"
    elif stage == "message_role":
        message["role"] = "user"
    elif stage == "message_count":
        # Concatenating separate answers would yield a valid JSON object.
        part = message["content"][0]
        part["text"], rest = part["text"][:5], part["text"][5:]
        body["output"].append(dict(type="message", content=[dict(type="output_text", text=rest)]))
    elif stage == "message_part":
        message["content"].append(dict(type="refusal", refusal="private-content"))
    elif stage == "output_block_type":
        body["output"].insert(0, {"private-content": True})
    elif stage == "search_id_type":
        search["results"][0]["id"] = "private-content"
    elif stage == "response_error":
        body["error"] = {"message": "private-content"}
    else:
        del body["output"]
    result = run(root, data, ok=False)
    assert result["validation_stage"] == stage and result["requests"] == 10
    receipts = read(root, "receipts?limit=100")["items"]
    assert receipts[0]["status"] == "incomplete"
    assert receipts[1]["target"] == "GLOBAL" and receipts[1]["attempt"]["http_status"] == 200
    assert receipts[1]["reason"] == "invalid_response:" + stage
    assert "private-content" not in json.dumps([result, receipts])
    assert not read(root, "today?entity=KR.010060")["current"]
    assert not read(root, "coverage")["feeds"]["GLOBAL.overnight"]["presentToday"]
