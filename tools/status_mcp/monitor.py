"""Project saved health into fixed, amount-free fields for the monitor capability."""
from datetime import date, datetime, time, timedelta, timezone

KST = timezone(timedelta(hours=9))
BLOCKS = ("NOT_ARMED PREFLIGHT SYSTEM APPROVAL_ERROR UNTRACKED_FILES DECISION DAY_LOSS TOTAL_LOSS "
          "EXECUTOR_ERROR REVIEWED REBASED DATE MA200 MA200_UNKNOWN HOLD_ONLY EXITED BUY_REJECTED FOREIGN_ORDER HOURS PNL_UNKNOWN SELLING "
          "OTHER_RECORD").split()
COMPLETED = {"collect": ("COLLECTED",), "verify": ("VERIFIED",),
             "decision": ("PAPER_READY", "ALREADY_SAVED"), "final": ("PAPER_CHECKED",)}
JOBS = ("WAIT RUNNING FAILED COLLECTED VERIFIED PRICE_ONLY PARTIAL PAPER_READY ALREADY_SAVED "
        "PAPER_CHECKED HOLD CLOSED").split()


def age(value, now):
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if stamp.tzinfo and stamp <= now:
            return int((now-stamp).total_seconds())
    except (TypeError, ValueError, AttributeError, OverflowError):
        pass
    return None


def only(value, choices):
    return value if value in choices else None


def obj(value):
    return value if isinstance(value, dict) else {}


def session_window(data, local):
    calendar = obj(data.get("calendar"))
    if calendar.get("day") != local.date().isoformat() or data.get("calendarUnknown"):
        return False, None
    try:
        previous = date.fromisoformat(calendar.get("previous"))
        if previous >= local.date():
            return False, None
        if data.get("session") is False:
            return False, previous
        opened = time.fromisoformat(calendar["open"])
        closed = time.fromisoformat(calendar["close"])
        if data.get("session") is not True or opened >= closed:
            return False, None
        return opened <= local.time() < closed, local.date() if local.time() >= closed else previous
    except (KeyError, TypeError, ValueError):
        return False, None


def monitor_summary(data, now):
    data = obj(data)
    system = obj(data.get("system"))
    at = data.get("at")
    seconds = age(at, now)
    result = dict(status="MISSING", ageSeconds=seconds, executorAgeSeconds=None, mode=None,
                  held=None, buyBlocks=None, limitHit=None, unresolved=None, preopen=None, evening=None)
    if seconds is None or system.get("at") != at or not isinstance(data.get("stale"), bool):
        return result
    local = now.astimezone(KST)
    current = local.date()
    if data["stale"] or seconds > 420 or at[:10] != current.isoformat():
        return {**result, "status": "STALE"}
    runtime = obj(system.get("oci"))
    executor = obj(runtime.get("executor"))
    monitor = obj(runtime.get("monitor"))
    checked = age(executor.get("at"), now)
    pending = obj(runtime.get("ledger")).get("unresolved")
    if isinstance(pending, bool):
        result["unresolved"] = pending
    result["executorAgeSeconds"] = checked
    if checked is not None and checked <= 180 and (now-timedelta(seconds=checked)).astimezone(KST).date() == current:
        result["mode"] = only(executor.get("mode"), ("LIVE", "DRY_RUN", "HALTED"))
        result["limitHit"] = only(monitor.get("limitHit"), ("NONE", "DAY", "TOTAL"))
        blocked = monitor.get("buyBlocks")
        if isinstance(blocked, list) and len(blocked) <= len(BLOCKS) and all(k in BLOCKS for k in blocked):
            result["buyBlocks"] = blocked
        if isinstance(monitor.get("held"), bool):
            result["held"] = monitor["held"]
    preopen = obj(data.get("oci"))
    result["preopen"] = {key: only(preopen.get(key), JOBS) for key in COMPLETED}
    trading, expected = session_window(data, local)
    evening = obj(system.get("evening"))
    if expected and evening.get("day") == expected.isoformat():
        result["evening"] = {
            "day": expected.isoformat(),
            "serviceFailed": True if evening.get("serviceFailed") is True else None,
            **{key: only(evening.get(key), ("CONTINUE_CAPTURE", "INPUT_UNAVAILABLE"))
               for key in ("development", "forward")},
        }
    if (system.get("state") in ("warn", "error") or result["mode"] == "HALTED" or result["unresolved"]
            or result["limitHit"] in ("DAY", "TOTAL") or result["buyBlocks"]
            or any(v in ("FAILED", "HOLD", "PARTIAL") for v in result["preopen"].values())
            or evening.get("serviceFailed") is True
            or "INPUT_UNAVAILABLE" in (result["evening"] or {}).values()):
        result["status"] = "PROBLEM"
    elif (system.get("state") == "ok" and executor.get("state") == "ok" and result["evening"]
          and trading and result["evening"]["development"] and result["evening"]["forward"]
          and all(result["preopen"][k] in allowed for k, allowed in COMPLETED.items())
          and all(v is not None for v in result.values())):
        result["status"] = "OK"
    return result
