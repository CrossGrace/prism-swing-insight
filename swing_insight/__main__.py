"""Separate CLI: research, audit and paper fills; no live-order command exists."""

from __future__ import annotations

import argparse
import asyncio
import json
from datetime import date
from pathlib import Path
from time import perf_counter
from zoneinfo import ZoneInfo

from swing_insight.analyst import analyze_thesis
from swing_insight.blind import BlindPolicy, BlindStudy
from swing_insight.journal import PaperPolicy, SwingJournal
from swing_insight.kis_minutes import KISMinuteClient
from swing_insight.market import evaluate_market
from swing_insight.minute_simulator import continuous_session_last_minute, replay_minutes
from swing_insight.minute_sweep import compare_entry_policies, entry_candidates, minute_policy_settings
from swing_insight.simulator import ReplayPolicy, replay_ticker
from swing_insight.sources import (get_financial_evidence, get_market_snapshots,
                                   get_public_research_ohlcv, get_public_research_kospi)
from swing_insight.watchlist import load_watchlist


def _float_grid(value: str) -> list[float]:
    try:
        return [float(part) for part in value.split(",")]
    except ValueError:
        raise argparse.ArgumentTypeError("Expected a comma-separated list of numbers") from None


def _minute_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--watchlist", default="examples/swing_watchlist_oci_ls.json")
    parser.add_argument("--ticker", default="010060", help="Six-digit ticker from the watchlist")
    parser.add_argument("--start", default="2026-09-11")
    parser.add_argument("--end", default="2026-11-27", help="Last completed KRX session; must be before today")
    parser.add_argument("--rsi-ceiling", type=float, default=45)
    parser.add_argument("--dip-pct", type=float, default=2)
    parser.add_argument("--stop-pct", type=float, default=3)
    parser.add_argument("--take-pct", type=float, default=5)
    parser.add_argument("--max-hold-days", type=int, default=3)
    parser.add_argument("--fee-bps", type=float, default=10)
    parser.add_argument("--sell-tax-bps", type=float, default=20)
    parser.add_argument("--slippage-bps", type=float, default=10)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Isolated KR fundamental swing research / paper trading")
    parser.add_argument("--db", default="runtime/swing_insight.sqlite", help="Separate paper and thesis SQLite file")
    subs = parser.add_subparsers(dest="command", required=True)

    review = subs.add_parser("review", help="Read-only MCP snapshot, optional OpenAI thesis check")
    review.add_argument("--watchlist", required=True)
    review.add_argument("--as-of", help="Completed Korean trading date YYYY-MM-DD")
    review.add_argument("--model", help="OpenAI model; omit to collect risk facts without an LLM call")
    review.add_argument("--news", action="store_true", help="Add optional KIS headline context")
    review.add_argument("--fundamentals", action="store_true",
                        help="Use PRISM's current WiseReport actual financial statements")

    replay = subs.add_parser("simulate", help="0..3 day historical OHLC replay, next-open fill; NO broker")
    replay.add_argument("--watchlist", required=True)
    replay.add_argument("--start", default="2026-01-01")
    replay.add_argument("--end", required=True, help="Last confirmed session date; preferably D-1")
    replay.add_argument("--rsi-ceiling", type=float, required=True)
    replay.add_argument("--dip-pct", type=float, required=True,
                        help="Required negative three-session return at signal close")
    replay.add_argument("--stop-pct", type=float, required=True)
    replay.add_argument("--take-pct", type=float, required=True)
    replay.add_argument("--max-hold-days", type=int, required=True, help="0..3 trading sessions after entry")
    replay.add_argument("--fee-bps", type=float, required=True)
    replay.add_argument("--sell-tax-bps", type=float, required=True)
    replay.add_argument("--slippage-bps", type=float, required=True)
    replay.add_argument("--source", choices=("prism-mcp", "public-research"), default="prism-mcp",
                        help="Public-research source is non-commercial, daily-only and no KIS key needed")
    replay.add_argument("--price-only", action="store_true",
                        help="Price-signal-only replay, explicitly ignoring currently known LTA facts")
    replay.add_argument("--assume-uptrend", action="store_true",
                        help="User scenario: bypass MarketPulse entirely, not a verified market state")
    replay.add_argument("--market-mode", choices=("strict", "tactical"), default="strict",
                        help="Tactical allows reduced-size contrarian entries in PRISM correction/pressure, with panic veto")

    minute_replay = subs.add_parser(
        "simulate-minutes",
        help="Use read-only KIS 1-minute OHLC for signals and simulated fills",
    )
    _minute_options(minute_replay)

    sweep = subs.add_parser("sweep-minutes", help="Compare 1-minute entry policies on one read-only KIS fetch")
    _minute_options(sweep)
    sweep.add_argument("--dip-grid", type=_float_grid,
                       help="Comma-separated three-minute dip thresholds in percent")
    sweep.add_argument("--rsi-grid", type=_float_grid,
                       help="Comma-separated RSI ceilings")
    sweep.add_argument("--hold-grid",
                       help="Comma-separated intraday hold limits in minutes; selects for trading frequency")
    sweep.add_argument("--validation-start", type=date.fromisoformat,
                       help="First date allowed in validation; defaults to the last ~30%% of sessions")
    sweep.add_argument("--min-trades", type=int, default=5,
                       help="Minimum completed search trades for a research candidate")

    setup = subs.add_parser("paper-init", help="One-time, explicit paper risk and cost budget")
    setup.add_argument("--capital", required=True, type=float)
    setup.add_argument("--single-limit", required=True, type=float,
                       help="Maximum fractional equity exposure to one ticker, e.g. 0.2")
    setup.add_argument("--total-limit", required=True, type=float)
    setup.add_argument("--fee-bps", required=True, type=float)
    setup.add_argument("--sell-tax-bps", required=True, type=float)

    fill = subs.add_parser("paper-fill", help="MANUAL hypothetical close fill (not a broker order)")
    fill.add_argument("--watchlist", required=True)
    fill.add_argument("--ticker", required=True)
    fill.add_argument("--side", required=True, choices=("BUY", "SELL"))
    fill.add_argument("--shares", required=True, type=int)
    fill.add_argument("--as-of", required=True)
    fill.add_argument("--request-id", required=True, help="Stable unique id for safe retries")

    subs.add_parser("status", help="Paper cash, holdings and last observed value")

    blind_init = subs.add_parser("blind-init", help="Seal a FUTURE-only OCI paper experiment (no broker)")
    blind_init.add_argument("--start-date", required=True, help="First FUTURE Korean session YYYY-MM-DD")
    blind_init.add_argument("--capital", required=True, type=float)
    blind_init.add_argument("--stop-pct", required=True, type=float)
    blind_init.add_argument("--take-pct", required=True, type=float)
    blind_init.add_argument("--max-hold-days", required=True, type=int)
    blind_init.add_argument("--fee-bps", required=True, type=float)
    blind_init.add_argument("--sell-tax-bps", required=True, type=float)
    blind_init.add_argument("--slippage-bps", required=True, type=float)

    blind_step = subs.add_parser("blind-step", help="PRISM MCP after-close forward session; NO backfill")
    blind_step.add_argument("--as-of", required=True, help="Must be today's completed KST session")

    subs.add_parser("blind-status", help="Verify frozen policy and append-only forward paper events")
    return parser


async def _run_review(args, journal: SwingJournal) -> list[dict]:
    as_of = args.as_of or date.today(ZoneInfo("Asia/Seoul")).isoformat()
    # Keep this independent of default PRISM scanner, report process and order loops.
    results = []
    for item in load_watchlist(args.watchlist):
        try:
            stock, index = await get_market_snapshots(item.ticker, as_of)
        except Exception:  # noqa: BLE001 - redact MCP/credential errors
            stock, index = {"error": "MCP_UNAVAILABLE"}, {"error": "MCP_UNAVAILABLE"}
        market = evaluate_market(ticker=item.ticker, as_of=as_of, stock=stock, index=index)
        news = ""
        if args.news:
            try:
                from prism_core.kr_news_context import fetch_context
                news = await fetch_context(item.company, market="KR")
            except Exception:  # noqa: BLE001 - optional headline evidence only
                pass
        financial_evidence = await get_financial_evidence(item.ticker, as_of) if args.fundamentals else ()
        opinion = await analyze_thesis(item, market, model=args.model, news_titles=news,
                                       additional_evidence=financial_evidence)
        results.append(journal.append_review(item, market, opinion, news_titles=news,
                                               additional_evidence=financial_evidence))
    return results


async def _run_simulate(args) -> dict:
    from datetime import datetime, timedelta

    end = date.fromisoformat(args.end)
    last_safe = datetime.now(ZoneInfo("Asia/Seoul")).date() - timedelta(days=1)
    if end > last_safe:
        raise ValueError("Backtest end must be before today (KST); intraday bars are unconfirmed")
    start = date.fromisoformat(args.start)
    policy = ReplayPolicy(args.rsi_ceiling, args.dip_pct, args.stop_pct,
                          args.take_pct, args.max_hold_days, args.fee_bps,
                          args.sell_tax_bps, args.slippage_bps)
    if args.assume_uptrend and args.market_mode != "strict":
        raise ValueError("--assume-uptrend conflicts with --market-mode tactical")
    results = []
    public_index = None
    if args.source == "public-research" and not args.assume_uptrend:
        public_index = await get_public_research_kospi(args.end)
    for item in load_watchlist(args.watchlist):
        if args.source == "public-research":
            stock = await get_public_research_ohlcv(item.ticker, args.end, start=args.start)
            index = public_index
        else:
            lookback = max(360, (end - start).days + 180)
            stock, index = await get_market_snapshots(item.ticker, args.end, history_days=lookback)
        results.append(replay_ticker(item=item, stock=stock, index=index,
                                     start=args.start, end=args.end, policy=policy,
                                     price_only=args.price_only, assume_uptrend=args.assume_uptrend,
                                     market_mode=args.market_mode))
    return {
        "scenario": "RESEARCH_ONLY_NOT_REALIZED_PERFORMANCE",
        "data_source": args.source,
        "market_assumption": ("FORCED_UPTREND" if args.assume_uptrend else
                              "PRISM_MARKET_PULSE_TACTICAL_SIZED" if args.market_mode == "tactical"
                              else "PRISM_MARKET_PULSE_STRICT"),
        "universe_selection_bias": "TWO_STOCKS_CHOSEN_WITH_TODAYS_KNOWLEDGE",
        "equal_weight_sleeves": len(results),
        "equal_weight_compounded_paper_return_pct": round(
            sum(r["compounded_net_sleeve_pct"] for r in results) / len(results), 3),
        "equal_weight_buyhold_reference_pct": round(
            sum(r["buyhold_close_to_close_pct"] for r in results) / len(results), 3),
        "per_ticker": results,
    }



def _krx_minute_sessions(start: date, end: date) -> list[tuple[str, str, str]]:
    import pandas_market_calendars as calendars

    schedule = calendars.get_calendar("XKRX").schedule(start, end)
    return [
        (day.date().isoformat(), "100000", "163000")
        if day.date() == date(2026, 11, 19)
        else (
            day.date().isoformat(),
            row.market_open.tz_convert("Asia/Seoul").strftime("%H%M%S"),
            row.market_close.tz_convert("Asia/Seoul").strftime("%H%M%S"),
        )
        for day, row in schedule.iterrows()
    ]


def _minute_policy(args) -> ReplayPolicy:
    return ReplayPolicy(args.rsi_ceiling, args.dip_pct, args.stop_pct,
                        args.take_pct, args.max_hold_days, args.fee_bps,
                        args.sell_tax_bps, args.slippage_bps)


def _minute_inputs(args):
    from datetime import datetime

    start, end = date.fromisoformat(args.start), date.fromisoformat(args.end)
    if not start <= end < datetime.now(ZoneInfo("Asia/Seoul")).date():
        raise ValueError("MINUTE_REPLAY_REQUIRES_PAST_DATE_RANGE")
    item = next((item for item in load_watchlist(args.watchlist) if item.ticker == args.ticker), None)
    if item is None:
        raise ValueError("Ticker is not present in the selected watchlist")
    schedule = _krx_minute_sessions(start, end)
    if not schedule:
        raise ValueError("MINUTE_REPLAY_HAS_NO_KRX_SESSIONS")
    return item, schedule


def _fetch_minutes(ticker, schedule):
    client = KISMinuteClient()
    client.ensure_token()
    bars = []
    received = 0
    missing_close_auction_dates = []
    for day, opening, closing in schedule:
        try:
            session = client.fetch_session_minute_bars(
                ticker, day, opening=opening, closing=closing, strict_coverage=True,
            )
        except ValueError as exc:
            raise ValueError(f"{day}: {exc}") from None
        received += len(session)
        if session[-1].time != closing:
            missing_close_auction_dates.append(day)
        last_minute = continuous_session_last_minute(closing)
        bars.append([bar for bar in session if bar.time <= last_minute])
    return bars, {
        "queried_minute_sessions": len(bars),
        "minute_bars_received": received,
        "continuous_minute_bars_replayed": sum(map(len, bars)),
        "missing_close_auction_dates": missing_close_auction_dates,
        "minute_page_calls": client.minute_page_calls,
    }


def _run_minute_simulate(args) -> dict:
    policy = _minute_policy(args)
    item, schedule = _minute_inputs(args)
    bars, coverage = _fetch_minutes(item.ticker, schedule)
    return {
        "scenario": "MINUTE_ONLY_HISTORICAL_REPLAY",
        "minute_source": "KIS KRX quote endpoint",
        "requested_start": args.start,
        "requested_end": args.end,
        "policy": minute_policy_settings(policy),
        "results": [{
            "ticker": item.ticker,
            "company": item.company,
            **coverage,
            **replay_minutes(bars, policy),
        }],
    }


def _run_minute_sweep(args) -> dict:
    baseline = _minute_policy(args)
    holds = ()
    if args.hold_grid is not None:
        try:
            holds = tuple(dict.fromkeys(int(value) for value in args.hold_grid.split(",")))
        except ValueError:
            raise ValueError("MINUTE_HOLD_GRID_REQUIRES_INTEGERS") from None
        if any(not 1 <= value <= 390 for value in holds):
            raise ValueError("MINUTE_HOLD_LIMIT_MUST_BE_1_TO_390")
    dips = args.dip_grid or ([0.20, 0.35, 0.50] if holds else [0.5, 1, 1.5, 2])
    candidates = entry_candidates(baseline, dips, args.rsi_grid or [45, 50])
    if len(candidates) * len(holds) > 64:
        raise ValueError("MINUTE_SWEEP_REQUIRES_AT_MOST_64_INTRADAY_POLICIES")
    item, schedule = _minute_inputs(args)
    if args.validation_start is None:
        split = len(schedule) * 7 // 10
    else:
        split = sum(day < args.validation_start.isoformat() for day, _, _ in schedule)
    if not 0 < split < len(schedule):
        raise ValueError("MINUTE_SWEEP_REQUIRES_SEARCH_AND_VALIDATION_SESSIONS")
    if args.min_trades < 1:
        raise ValueError("MINUTE_SWEEP_MIN_TRADES_MUST_BE_POSITIVE")
    started = perf_counter()
    bars, coverage = _fetch_minutes(item.ticker, schedule)
    fetched = perf_counter()
    comparison = compare_entry_policies(bars, candidates, validation_index=split,
                                        min_trades=args.min_trades, hold_grid=holds)
    return {
        "scenario": "MINUTE_ENTRY_POLICY_HISTORICAL_SWEEP",
        "minute_source": "KIS KRX quote endpoint",
        "ticker": item.ticker,
        "company": item.company,
        "fetch_seconds": round(fetched - started, 3),
        "replay_seconds": round(perf_counter() - fetched, 3),
        **coverage,
        **comparison,
    }


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        # Pure historical research must not create or modify a paper account.
        if args.command == "simulate":
            result = asyncio.run(_run_simulate(args))
        elif args.command == "simulate-minutes":
            result = _run_minute_simulate(args)
        elif args.command == "sweep-minutes":
            result = _run_minute_sweep(args)
        elif args.command == "review":
            journal = SwingJournal(Path(args.db))
            result = asyncio.run(_run_review(args, journal))
        elif args.command == "paper-init":
            journal = SwingJournal(Path(args.db))
            journal.initialize_paper(PaperPolicy(
                args.capital, args.single_limit, args.total_limit,
                args.fee_bps, args.sell_tax_bps,
            ))
            result = {"status": "PAPER_ACCOUNT_INITIALIZED", "live_orders": False}
        elif args.command == "paper-fill":
            journal = SwingJournal(Path(args.db))
            result = journal.paper_fill(
                ticker=args.ticker, side=args.side, shares=args.shares,
                as_of=args.as_of, request_id=args.request_id,
                current_tickers={item.ticker for item in load_watchlist(args.watchlist)},
            )
        elif args.command == "blind-init":
            result = BlindStudy(args.db).initialize(BlindPolicy(
                start_date=args.start_date, initial_cash=args.capital,
                stop_pct=args.stop_pct, take_pct=args.take_pct,
                max_hold_days=args.max_hold_days,
                fee_bps=args.fee_bps, sell_tax_bps=args.sell_tax_bps,
                slippage_bps=args.slippage_bps))
        elif args.command == "blind-step":
            result = asyncio.run(BlindStudy(args.db).step(args.as_of))
        elif args.command == "blind-status":
            result = BlindStudy(args.db).status()
        else:
            journal = SwingJournal(Path(args.db))
            result = journal.paper_snapshot()
    except (ValueError, OSError, json.JSONDecodeError) as exc:
        # Do not echo secrets, provider exception strings or private data.
        print(json.dumps({"status": "ERROR", "reason": str(exc)}, ensure_ascii=False))
        return 2
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
