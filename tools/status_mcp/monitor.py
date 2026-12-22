"""Project saved health into fixed, amount-free fields for the monitor capability."""
from datetime import date, datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))
BLOCKS = ("NOT_ARMED PREFLIGHT SYSTEM APPROVAL_ERROR UNTRACKED_FILES DECISION DAY_LOSS TOTAL_LOSS "
          "EXECUTOR_ERROR REVIEWED DATE EXITED HOURS PNL_UNKNOWN SELLING").split()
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


def monitor_summary(data, now):
    data = obj(data)
    system = obj(data.get("system"))
    at = data.get("at")
    seconds = age(at, now)
    result = dict(status="MISSING", ageSeconds=seconds, executorAgeSeconds=None, mode=None,
                  held=None, buyBlocks=None, limitHit=None, unresolved=None, preopen=None, evening=None)
    if seconds is None or system.get("at") != at or not isinstance(data.get("stale"), bool):
        return result
    current = now.astimezone(KST).date()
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
    result["preopen"] = {key: only(preopen.get(key), JOBS) for key in ("collect", "verify", "decision", "final")}
    evening = obj(system.get("evening"))
    try:
        day = date.fromisoformat(evening.get("day"))
    except (TypeError, ValueError):
        day = None
    if day and day <= current and day.isoformat() == evening["day"]:
        result["evening"] = {
            "day": day.isoformat(),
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
          and data.get("session") is True and result["evening"]["development"] and result["evening"]["forward"]
          and all(v is not None for v in (*result.values(), *result["preopen"].values()))):
        result["status"] = "OK"
    return result
