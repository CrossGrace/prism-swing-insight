"""One isolated ChatGPT subscription turn per E3 reservation. No CLI entry point.

The only public operation goes through e3.run_one. A runtime that does not
attest its model and effort is unsuitable, even if it accepts the CLI flags.
"""
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time

from . import e3, store


_SCHEMA = dict(type="object", required=["action"], additionalProperties=False,
               properties=dict(action=dict(type="string", enum=["ALLOW", "WAIT", "AVOID"])))
_DISABLED = ("shell_tool", "unified_exec", "apps", "plugins", "multi_agent", "memories")
_OPTIONS = (
    'forced_login_method="chatgpt"', 'approval_policy="never"', 'web_search="disabled"',
    'mcp_servers={}', 'history.persistence="none"', 'project_doc_max_bytes=0',
    'model_provider="e3"',
    # Same subscription transport, no custom URL, HTTP key or retry budget.
    'model_providers.e3={name="OpenAI",wire_api="responses",requires_openai_auth=true,'
    'request_max_retries=0,stream_max_retries=0}',
)
_KEYS = ("OPENAI_API_KEY", "CODEX_API_KEY", "AZURE_OPENAI_API_KEY", "OPENAI_BASE_URL",
         "OPENAI_API_BASE", "CODEX_HOME", "OPENAI_ORG_ID")


def _invoke(command, folder, data, deadline):
    home = Path.home()
    env = dict(HOME=str(home), PATH="/usr/local/bin:/usr/bin:/bin", LANG="C.UTF-8", TZ="Asia/Seoul")
    args = [str(home/".local/bin/codex"), *command]
    e3._check(time.monotonic() < deadline, "TIMEOUT")
    with subprocess.Popen(args, cwd=folder, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, start_new_session=True) as proc:
        try:
            out, err = proc.communicate(data, timeout=max(0, deadline-time.monotonic()))
        except BaseException:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
        e3._check(proc.returncode == 0 and time.monotonic() <= deadline, "SUBSCRIPTION_FAILED")
        return out, err


def _answer(out, err):
    # Never use assistant-authored content to establish the actual model.
    models, efforts, answers = set(), set(), []
    for line in err.decode().splitlines():
        if line.startswith("model: "):
            models.add(line.removeprefix("model: ").strip())
        elif line.startswith("reasoning effort: "):
            efforts.add(line.removeprefix("reasoning effort: ").strip())
        else:
            e3._check(line.strip() in ("", "Reading prompt from stdin..."), "UNEXPECTED_DIAGNOSTIC")
    events = [json.loads(line, object_pairs_hook=e3._unique) for line in out.splitlines()]
    kinds = [e["type"] for e in events]
    e3._check(kinds[:2] == ["thread.started", "turn.started"] and kinds[-1] == "turn.completed"
              and events[0]["thread_id"], "INVALID_TURN")
    for i, event in enumerate(events):
        e3._check(not event.get("error"), "SUBSCRIPTION_FAILED")
        if "model" in event:
            models.add(event["model"])
        for key in ("effort", "reasoning_effort", "model_reasoning_effort"):
            if key in event:
                efforts.add(event[key])
        if 2 <= i < len(events)-1:
            item = event["item"]
            e3._check(event["type"] in ("item.started", "item.updated", "item.completed")
                      and item["type"] in ("reasoning", "agent_message"), "UNEXPECTED_TOOL")
            if item["type"] == "agent_message" and event["type"] == "item.completed":
                answers.append(json.loads(item["text"], object_pairs_hook=e3._unique))
    e3._check(models == {e3.MODEL} and efforts == {e3.EFFORT}, "MODEL_MISMATCH")
    answer, = answers
    e3._check(type(answer) is dict and set(answer) == {"action"}, "INVALID_RESPONSE")
    return dict(answer, model=models.pop(), effort=efforts.pop())


def run_one(*, ready, **request):
    """ready must confirm subscription plan, available quota and operational priority."""
    def ask(payload, *, model, effort, timeout):
        day = e3._now().date()
        deadline = time.monotonic() + timeout
        e3._check((model, effort, timeout) == (e3.MODEL, e3.EFFORT, 60)
                  and not any(os.getenv(k) for k in _KEYS), "SUBSCRIPTION_ONLY")
        with tempfile.TemporaryDirectory(prefix="e3-", dir="/tmp") as folder:
            out, err = _invoke(["login", "status"], folder, b"", min(deadline, time.monotonic()+5))
            e3._check((out+err).strip() == b"Logged in using ChatGPT", "SUBSCRIPTION_ONLY")
            schema = Path(folder)/"action.json"
            schema.write_text(store.canonical(_SCHEMA), encoding="utf-8")
            cmd = ["exec", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
                   "--sandbox", "read-only", "--ephemeral", "--json", "-m", model,
                   "-c", f'model_reasoning_effort="{effort}"', "--output-schema", str(schema)]
            for value in _OPTIONS:
                cmd.extend(["-c", value])
            for feature in _DISABLED:
                cmd.extend(["--disable", feature])
            e3._check(e3._window(ready).date() == day, "DATE_CHANGED")
            return _answer(*_invoke([*cmd, "-"], folder, store.canonical(payload).encode(), deadline))

    return e3.run_one(ask=ask, ready=ready, **request)
