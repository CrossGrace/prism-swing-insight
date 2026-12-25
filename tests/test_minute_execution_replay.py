from __future__ import annotations

from datetime import datetime, timedelta

import pytest

from swing_insight.kis_minutes import KISMinuteClient
from swing_insight.minute_simulator import (
    MinuteBar,
    MinuteDataUnavailable,
    normalize_minute_session,
    replay_minute_execution,
    summarize_returns,
)
from swing_insight.simulator import ReplayPolicy


def policy(max_hold_days: int = 0) -> ReplayPolicy:
    return ReplayPolicy(45, 2, 3, 5, max_hold_days, 10, 20, 10)


def minute(day: str, time_text: str, *, open_price: float = 100,
           high: float = 101, low: float = 99, close: float = 100) -> MinuteBar:
    return MinuteBar(day, time_text, open_price, high, low, close, 100)


def sample_trade(day: str = "2026-11-27") -> dict:
    return {
        "signal_date": "2026-11-26",
        "entry_date": day,
        "exit_date": day,
        "exit_reason": "STOP_FIRST_OR_COLLISION",
        "net_return_pct": -3.2,
    }


def test_normalize_minute_session_sorts_and_deduplicates_identical_rows():
    day = "2026-11-27"
    rows = [
        {"date": day, "time": "150000", "open": 100, "high": 101,
         "low": 99, "close": 100, "volume": 1},
        {"date": day, "time": "090000", "open": 100, "high": 101,
         "low": 99, "close": 100, "volume": 1},
        {"date": day, "time": "090000", "open": 100, "high": 101,
         "low": 99, "close": 100, "volume": 1},
    ]
    bars = normalize_minute_session(rows, day)
    assert [bar.time for bar in bars] == ["090000", "150000"]


def test_normalize_minute_session_rejects_conflicting_duplicate_or_partial_day():
    day = "2026-11-27"
    conflict = [
        {"date": day, "time": "090000", "open": 100, "high": 101,
         "low": 99, "close": 100, "volume": 1},
        {"date": day, "time": "090000", "open": 100, "high": 102,
         "low": 99, "close": 100, "volume": 1},
        {"date": day, "time": "150000", "open": 100, "high": 101,
         "low": 99, "close": 100, "volume": 1},
    ]
    with pytest.raises(MinuteDataUnavailable, match="CONFLICTING_DUPLICATE"):
        normalize_minute_session(conflict, day)
    partial = [
        {"date": day, "time": "093000", "open": 100, "high": 101,
         "low": 99, "close": 100, "volume": 1},
        {"date": day, "time": "150000", "open": 100, "high": 101,
         "low": 99, "close": 100, "volume": 1},
    ]
    with pytest.raises(MinuteDataUnavailable, match="INCOMPLETE_MINUTE_SESSION"):
        normalize_minute_session(partial, day)


def test_partial_live_session_is_bounded_to_regular_minutes_and_needs_opening_data():
    day = "2026-11-27"

    def row(stamp):
        return {"date": day, "time": stamp, "open": 100, "high": 101,
                "low": 99, "close": 100, "volume": 1}

    rows = [row("090000"), row("090100"), row("090200")]
    assert [bar.time for bar in normalize_minute_session(rows, day, allow_partial_session=True)] == [
        "090000", "090100", "090200",
    ]
    with pytest.raises(MinuteDataUnavailable, match="INCOMPLETE_CONTINUOUS_MINUTE_SESSION"):
        normalize_minute_session(rows, day, strict_coverage=True)
    with pytest.raises(MinuteDataUnavailable, match="INVALID_PARTIAL_MINUTE_SESSION_BOUNDS"):
        normalize_minute_session([row("090200"), row("090300")], day, allow_partial_session=True)
    with pytest.raises(MinuteDataUnavailable, match="INVALID_PARTIAL_MINUTE_SESSION_BOUNDS"):
        normalize_minute_session([row("090000"), row("153000")], day, allow_partial_session=True)


def test_minute_replay_uses_stop_first_inside_one_minute_and_same_daily_entry():
    day = "2026-11-27"
    bars = [
        minute(day, "090000", high=106, low=96, close=102),
        minute(day, "150000"),
    ]
    result = replay_minute_execution(
        daily_trade=sample_trade(day),
        daily_stock={day: {"Open": 100, "High": 106, "Low": 96, "Close": 102}},
        session_dates=[day], minute_bars_by_date={day: bars}, policy=policy(),
    )
    assert result["entry_price"] == pytest.approx(100.1)
    assert result["minute_exit_reason"] == "STOP_FIRST_OR_COLLISION"
    assert result["minute_exit_time"] == "090000"
    assert result["minute_exit_price"] < 97.1
    assert result["minute_net_return_pct"] < result["daily_net_return_pct"]


def test_minute_replay_respects_event_order_between_minutes():
    day = "2026-11-27"
    bars = [
        minute(day, "090000", high=106, low=99, close=104),
        minute(day, "090100", high=107, low=96, close=101),
        minute(day, "150000"),
    ]
    result = replay_minute_execution(
        daily_trade=sample_trade(day),
        daily_stock={day: {"Open": 100}},
        session_dates=[day], minute_bars_by_date={day: bars}, policy=policy(),
    )
    assert result["minute_exit_time"] == "090000"
    assert result["minute_exit_reason"] == "TAKE"


def test_minute_replay_uses_open_for_stop_gap_and_last_bar_for_time_exit():
    day = "2026-11-27"
    gap = replay_minute_execution(
        daily_trade=sample_trade(day),
        daily_stock={day: {"Open": 100}},
        session_dates=[day],
        minute_bars_by_date={day: [
            minute(day, "090000"),
            minute(day, "090100", open_price=95, high=96, low=94, close=95),
            minute(day, "150000"),
        ]},
        policy=policy(),
    )
    assert gap["minute_exit_reason"] == "STOP_GAP"
    assert gap["minute_exit_time"] == "090100"

    timed = replay_minute_execution(
        daily_trade=sample_trade(day),
        daily_stock={day: {"Open": 100}},
        session_dates=[day],
        minute_bars_by_date={day: [
            minute(day, "090000"),
            minute(day, "150000", open_price=100, high=102, low=99, close=101),
        ]},
        policy=policy(),
    )
    assert timed["minute_exit_reason"] == "TIME_EXIT"
    assert timed["minute_exit_time"] == "150000"
    assert timed["minute_net_return_pct"] > 0


def test_minute_replay_requires_a_complete_max_hold_window():
    start = datetime.fromisoformat("2026-11-25")
    sessions = [(start + timedelta(days=offset)).date().isoformat()
                for offset in (0, 1, 2)]
    with pytest.raises(MinuteDataUnavailable, match="HORIZON_AFTER_END_DATE"):
        replay_minute_execution(
            daily_trade=sample_trade(sessions[0]),
            daily_stock={sessions[0]: {"Open": 100}},
            session_dates=sessions,
            minute_bars_by_date={}, policy=policy(max_hold_days=3),
        )


def test_metrics_split_wins_losses_and_report_payoff_ratio():
    result = summarize_returns([10, 5, -5, -10])
    assert result["count"] == 4
    assert result["win_rate_pct"] == 50
    assert result["average_win_pct"] == 7.5
    assert result["average_loss_pct"] == -7.5
    assert result["payoff_ratio"] == 1


def test_kis_minute_client_pages_back_and_deduplicates_without_network():
    client = KISMinuteClient(
        app_key="key", app_secret="secret", access_token="token",
        sleeper=lambda _: None, request_interval=0,
    )
    day = "2026-11-27"
    calls = []

    def row(time_text: str) -> dict:
        return {
            "stck_bsop_date": "20261127",
            "stck_cntg_hour": time_text,
            "stck_oprc": "100",
            "stck_hgpr": "101",
            "stck_lwpr": "99",
            "stck_prpr": "100",
            "cntg_vol": "10",
        }

    def times_from(end: str, count: int) -> list[str]:
        value = datetime.strptime(end, "%H%M%S")
        return [(value - timedelta(minutes=i)).strftime("%H%M%S")
                for i in range(count)]

    pages = [
        {"rt_cd": "0", "output2": [row(value) for value in times_from("153000", 120)]},
        {"rt_cd": "0", "output2": [row("133100")] +
         [row(value) for value in times_from("105900", 120)]},
    ]

    def fake_page(symbol: str, date_text: str, cursor: str) -> dict:
        calls.append(cursor)
        return pages.pop(0)

    client._minute_page = fake_page
    bars = client.fetch_session_minute_bars("010060", day)
    assert calls == ["153000", "133100"]
    assert len(bars) == 240
    assert bars[0].time == "090000"
    assert bars[-1].time == "153000"


def test_minute_simulation_cli_exposes_frozen_defaults():
    from swing_insight.__main__ import _parser

    args = _parser().parse_args(["simulate-minutes"])
    assert args.command == "simulate-minutes"
    assert args.ticker == "010060"
    assert (args.start, args.end) == ("2026-09-11", "2026-11-27")
    assert (args.rsi_ceiling, args.dip_pct, args.stop_pct, args.take_pct) == (45, 2, 3, 5)
    assert (args.max_hold_days, args.fee_bps, args.sell_tax_bps, args.slippage_bps) == (3, 10, 20, 10)


def minute_reversal(day: str, *, winning_high: float = 108) -> list[MinuteBar]:
    from datetime import datetime

    opening = datetime.strptime("090000", "%H%M%S")
    result = [minute(day, (opening + timedelta(minutes=i)).strftime("%H%M%S"),
                     open_price=price, high=price, low=price, close=price)
              for i, price in enumerate([110] * 12 + [106, 100, 101])]
    result.append(minute(day, "091500", open_price=102, high=winning_high, low=101, close=102))
    return result


def test_minute_signal_uses_next_open_and_needs_no_daily_trade():
    from swing_insight.minute_simulator import replay_minutes

    day = "2026-11-27"
    bars = minute_reversal(day)
    result = replay_minutes([bars], policy())
    trade, = result["trades"]
    assert result["signals"] == 1
    assert trade["signal_time"] == "091400"
    assert trade["entry_time"] == trade["exit_time"] == "091500"
    assert trade["entry_price"] == pytest.approx(102.102)
    assert trade["exit_reason"] == "TAKE"
    assert trade["net_return_pct"] > 0
    assert replay_minutes([bars[:-1]], policy())["trades"] == []


def test_minute_replay_does_not_treat_open_position_as_closed_profit():
    from swing_insight.minute_simulator import replay_minutes

    result = replay_minutes([minute_reversal("2026-11-27", winning_high=103)], policy(3))
    assert result["signals"] == 1
    assert result["open_position"]["entry_time"] == "091500"
    assert result["trades"] == []
    assert result["minute_execution_metrics"]["win_rate_pct"] is None


def test_minute_cli_reads_all_sessions_with_no_daily_provider(monkeypatch):
    from swing_insight import __main__ as cli
    from swing_insight.minute_simulator import continuous_session_last_minute

    schedule = [("2026-11-19", "100000", "163000"), ("2026-11-27", "090000", "153000")]
    calls = []

    class Feed:
        minute_page_calls = 0

        def ensure_token(self):
            calls.append("token")

        def fetch_session_minute_bars(self, ticker, day, *, opening, closing, strict_coverage):
            calls.append((ticker, day, opening, closing, strict_coverage))
            self.minute_page_calls += 1
            return [minute(day, opening), minute(day, continuous_session_last_minute(closing)),
                    minute(day, closing)]

    monkeypatch.setattr(cli, "KISMinuteClient", Feed)
    monkeypatch.setattr(cli, "_krx_minute_sessions", lambda *_: schedule)
    result, = cli._run_minute_simulate(cli._parser().parse_args(["simulate-minutes"]))["results"]
    assert calls == ["token", *(("010060", *session, True) for session in schedule)]
    assert result["minute_bars_received"] == 6
    assert result["continuous_minute_bars_replayed"] == 4
    assert result["missing_close_auction_dates"] == []
    assert result["queried_minute_sessions"] == 2
    assert result["signals"] == 0
    assert result["status"] == "MINUTE_REPLAY_NO_CLOSED_TRADES"


def test_minute_strict_coverage_uses_special_session_end():
    day = "2026-11-19"
    def row(stamp):
        return {"time": stamp, "open": 100, "high": 101, "low": 99, "close": 100, "volume": 1}

    assert len(normalize_minute_session(
        [row("100000"), row("161900")], day, opening="100000", closing="163000",
        strict_coverage=True,
    )) == 2
    with pytest.raises(MinuteDataUnavailable, match="INCOMPLETE_CONTINUOUS_MINUTE_SESSION"):
        normalize_minute_session([row("100000"), row("163000")], day, opening="100000",
                                 closing="163000", strict_coverage=True)


def test_kis_minute_retries_rate_limit_delivered_as_http_500():
    from io import BytesIO
    from urllib.error import HTTPError

    def opener(request, **_):
        if not attempts:
            attempts.append(request)
            raise HTTPError(request.full_url, 500, "", None,
                            BytesIO(b'{"msg_cd":"EGW00201","msg1":"omitted"}'))
        return BytesIO(b'{"rt_cd":"0","output2":[]}')

    attempts, sleeps = [], []
    client = KISMinuteClient(
        app_key="key", app_secret="secret", access_token="token",
        opener=opener, sleeper=sleeps.append, request_interval=0,
    )
    assert client._minute_page("010060", "20260928", "153000")["rt_cd"] == "0"
    assert client.minute_page_calls == 2
    assert sleeps == [61]


def test_kis_answer_cut_in_the_middle_is_a_transport_failure():
    from http.client import IncompleteRead
    from io import BytesIO

    class Cut(BytesIO):
        def read(self, *_):
            raise IncompleteRead(b'{"rt_cd":')

    client = KISMinuteClient(app_key="key", app_secret="secret", access_token="token",
                             opener=lambda *_, **__: Cut(), request_interval=0)
    with pytest.raises(ValueError, match="^KIS_TRANSPORT_FAILED$"):
        client._minute_page("010060", "20260928", "153000")


def test_kis_refusal_cut_in_the_middle_keeps_its_status():
    from http.client import IncompleteRead
    from io import BytesIO
    from urllib.error import HTTPError

    from swing_insight.kis_minutes import KISHTTPError, _json_body

    class Cut(BytesIO):
        def read(self, *_):
            raise IncompleteRead(b'{"msg_cd":')

    def refuse(*_, **__):
        raise HTTPError("https://example.invalid", 502, "", None, Cut())

    with pytest.raises(KISHTTPError, match="^KIS_HTTP_FAILED_502_UNKNOWN$"):
        _json_body(None, refuse)


def test_same_day_export_uses_actual_calendar_close():
    from datetime import datetime
    from zoneinfo import ZoneInfo

    from swing_insight.export_oci_minutes import _same_day_closed

    schedule = [("2027-01-04", "100000", "153000"), ("2027-01-05", "090000", "153000")]
    tz = ZoneInfo("Asia/Seoul")
    assert not _same_day_closed(schedule, datetime(2027, 1, 4, 15, 29, 59, tzinfo=tz))
    assert _same_day_closed(schedule, datetime(2027, 1, 4, 15, 30, tzinfo=tz))
    assert not _same_day_closed(schedule, datetime(2027, 1, 6, 16, 30, tzinfo=tz))


def test_latest_schedule_includes_current_session_only_when_live_partial_is_allowed(monkeypatch):
    from datetime import date, datetime
    from zoneinfo import ZoneInfo

    from swing_insight import export_oci_minutes as exporter

    start = date(2026, 12, 4)
    schedule = [(start.isoformat(), '090000', '153000')]
    monkeypatch.setattr(exporter, '_krx_minute_sessions', lambda *_: schedule)
    now = datetime(2026, 12, 4, 9, 10, tzinfo=ZoneInfo('Asia/Seoul'))
    assert exporter._latest_schedule(start, now) == []
    assert exporter._latest_schedule(start, now, allow_partial_today=True) == schedule


@pytest.mark.parametrize(("hour", "expected"), [(14, ["2026-12-02"]), (16, ["2026-12-02", "2026-12-04"])])
def test_latest_minute_export_fills_gaps_and_only_adds_completed_sessions(monkeypatch, tmp_path, hour, expected):
    import json
    import sys
    from datetime import datetime
    from types import SimpleNamespace
    from zoneinfo import ZoneInfo

    from swing_insight import export_oci_minutes as exporter

    previous = tmp_path / "previous.json"
    output = tmp_path / "latest.json"
    rows = [["090000", 100, 100, 100, 100, 1]]
    base = {"version": 1, "ticker": "010060", "validationStart": "2026-12-02",
            "sessions": [["2026-12-01", rows], ["2026-12-03", rows]]}
    previous.write_text(json.dumps(base))
    calls = []

    class Clock:
        @staticmethod
        def now(zone):
            assert zone == ZoneInfo("Asia/Seoul")
            return datetime(2026, 12, 4, hour, 0, tzinfo=zone)

    class Feed:
        def ensure_token(self):
            pass

        def fetch_session_minute_bars(self, ticker, day, **options):
            calls.append((ticker, day, options["strict_coverage"]))
            return [SimpleNamespace(time="151900", open=100, high=100, low=100, close=100, volume=1)]

    def calendar(start, end):
        assert (start.isoformat(), end.isoformat()) == ("2026-12-01", "2026-12-04")
        return [(f"2026-12-0{day}", "090000", "153000") for day in range(1, 5)]

    monkeypatch.setattr(exporter, "datetime", Clock)
    monkeypatch.setattr(exporter, "_krx_minute_sessions", calendar)
    monkeypatch.setattr(exporter, "KISMinuteClient", Feed)
    monkeypatch.setattr(sys, "argv", ["export", "--refresh-from", str(previous), "--out", str(output)])
    assert exporter.main() == 0
    result = json.loads(output.read_text())
    assert result["sessions"][0] == base["sessions"][0]
    assert result["sessions"][2] == base["sessions"][1]
    assert result["sessions"][-1][0] == ("2026-12-04" if hour >= 15 else "2026-12-03")
    assert result["validationStart"] == base["validationStart"]
    assert json.loads(previous.read_text()) == base
    assert calls == [("010060", day, True) for day in expected]
