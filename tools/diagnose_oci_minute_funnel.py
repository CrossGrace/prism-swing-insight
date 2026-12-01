"""One-off read-only OCI diagnosis, prints aggregate counts only."""
from collections import Counter
from datetime import date
from swing_insight.__main__ import _krx_minute_sessions
from swing_insight.kis_minutes import KISMinuteClient
from swing_insight.minute_simulator import continuous_session_last_minute, replay_minutes, _minute_number
from swing_insight.simulator import ReplayPolicy, _rsi
import json

calendar = _krx_minute_sessions(date(2026, 9, 11), date(2026, 11, 27))
client = KISMinuteClient()
client.ensure_token()
sessions = []
for day, opening, closing in calendar:
    try:
        bars = client.fetch_session_minute_bars("010060", day, opening=opening, closing=closing, strict_coverage=True)
    except ValueError as exc:
        raise SystemExit(f"{day}: {exc}") from None
    sessions.append([b for b in bars if b.time <= continuous_session_last_minute(closing)])
    if len(sessions) % 13 == 0:
        print("SESSIONS_RECEIVED", len(sessions), flush=True)

def diagnosis():
    m, old = Counter(), Counter()
    most = most_rebound = 0.0
    crossings = {0.5: Counter(), 1.0: Counter(), 1.5: Counter(), 2.0: Counter()}
    stamps = [{b.time: b.close for b in s if b.volume > 0} for s in sessions]
    for day_index, session in enumerate(sessions):
        bars = [b for b in session if b.volume > 0]
        closes = []
        for i, b in enumerate(bars):
            closes.append(b.close)
            m["traded_bars"] += 1
            if i < 14 or i == len(bars) - 1:
                continue
            m["warm_and_next_bar"] += 1
            if _minute_number(b.time) - _minute_number(bars[i - 3].time) != 3:
                continue
            m["eligible_consecutive"] += 1
            rebound = b.close > closes[-2]
            if rebound:
                m["rebound"] += 1
            dip = (1 - b.close / closes[-4]) * 100
            most = max(most, dip)
            if rebound:
                most_rebound = max(most_rebound, dip)
            # Compare counts, not performance, against the original three-session horizon.
            prior = stamps[day_index - 3].get(b.time) if day_index >= 3 else None
            targets = [(counts, level, dip) for level, counts in crossings.items()]
            if prior:
                old["eligible"] += 1
                targets.append((old, 2.0, (1 - b.close / prior) * 100))
            for counts, level, move in targets:
                if move + 1e-9 < level:
                    continue
                counts["dip"] += 1
                if not rebound:
                    continue
                counts["dip_and_rebound"] += 1
                if _rsi(closes) <= 45:
                    counts["all"] += 1
    return {"gate_counts": m, "max_dip_3m_pct": round(most, 4),
            "max_dip_3m_with_rebound_pct": round(most_rebound, 4),
            "threshold_counts": {str(k): dict(v) for k, v in crossings.items()},
            "three_session_same_minute_counts": old}

result = replay_minutes(sessions, ReplayPolicy(45, 2, 3, 5, 3, 10, 20, 10))
print("OCI_DIAGNOSTICS " + json.dumps({
    "sessions": len(sessions), "bars": sum(map(len, sessions)), "pages": client.minute_page_calls,
    "signals": result["signals"], "trades": len(result["trades"]), **diagnosis(),
}, sort_keys=True), flush=True)
