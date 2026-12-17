"""Default persisted indicators with exact-watermark fallback over daily OHLCV."""
import math
import re

from .store import (daily_bar_payload_revision, decode, digest, instant, local_day, now,
                    has_indicator_materializations, put_indicator_materialization,
                    require, token)

VERSION = "mi-daily-indicators-read-v1"
MAX_INPUT_ROWS = 5000
MAX_PERIOD = 500
DEFAULT_MA_PERIODS = (5, 20, 60, 120)
ICHIMOKU = dict(conversion=9, base=26, span_b=52, displacement_sessions=26)
MACD = dict(fast=12, slow=26, signal=9, ema_seed="first_full_period_sma")
RSI = dict(period=14, signal_period=9, method="wilder_rma", signal_method="sma_of_rsi",
           flat_value=50)
INDICATOR_NAMES = (
    "volume", "ma1", "ma2", "ma3", "ma4", "ichimoku_conversion", "ichimoku_base",
    "ichimoku_span_a", "ichimoku_span_b", "ichimoku_cloud_top", "ichimoku_cloud_bottom",
    "macd_line", "macd_signal", "macd_histogram", "rsi_14", "rsi_signal_9",
)
SUPPORTED = {
    "KR.010060": frozenset(("unadjusted", "adjusted")),
    "INDEX.KOSPI": frozenset(("index_reported",)),
    "INDEX.KOSDAQ": frozenset(("index_reported",)),
}


def _config(ma_periods):
    require(len(ma_periods) == 4 and len(set(ma_periods)) == 4)
    require(all(type(period) is int and 2 <= period <= MAX_PERIOD for period in ma_periods))
    return {
        "ma_method": "simple_moving_average",
        "ma_periods": list(ma_periods),
        "ichimoku": dict(ICHIMOKU),
        "macd": dict(MACD),
        "rsi": dict(RSI),
    }


def _input_watermark(rows, *, through_day, entity, source, provider, origin,
                     price_basis, config_hash):
    """Fingerprint the exact visible canonical history used before one output day."""
    used = [row for row in rows if row["d"] <= through_day]
    require(bool(used) and used[-1]["d"] == through_day)
    return digest(dict(
        contract="mi-indicator-input-watermark-v2", indicator_version=VERSION,
        entity=entity, source=source, provider=provider, origin=origin,
        price_basis=price_basis, config_hash=config_hash, through_day=through_day,
        rows=[dict(id=row["id"], day=row["d"], quality=row["quality"],
                   captured=row["captured"], available=row["available"],
                   inserted=row["inserted"],
                   session=row["session"], daily_finality=row["daily_finality"])
              for row in used],
    ))


def materialize_default(db, *, entity, origin, price_basis, cutoff):
    """Persist default indicators in the caller's candle-write transaction."""
    require(db.in_transaction and has_indicator_materializations(db))
    cutoff = instant(cutoff)
    rows = _read_rows(db, entity, "ohlcv", "KIS", origin, price_basis,
                      cutoff, local_day(cutoff))
    if not rows:
        return dict(inputRows=0, insertedRows=0)
    config = _config(DEFAULT_MA_PERIODS)
    config_hash = digest(config)
    outputs = calculate(rows, entity=entity, source="ohlcv", provider="KIS",
                        origin=origin, price_basis=price_basis,
                        ma_periods=DEFAULT_MA_PERIODS,
                        requested_days={row["d"] for row in rows})
    inserted = 0
    for item in outputs:
        watermark = _input_watermark(rows, through_day=item["d"], entity=entity,
                                     source="ohlcv", provider="KIS", origin=origin,
                                     price_basis=price_basis, config_hash=config_hash)
        payload = dict(version=VERSION, config=config, config_hash=config_hash,
                       input_watermark=watermark, points=item["points"])
        inserted += put_indicator_materialization(
            db, entity=entity, source="ohlcv", provider="KIS", origin=origin,
            price_basis=price_basis, date_key=item["d"], indicator_version=VERSION,
            config_hash=config_hash, input_watermark=watermark,
            materialized_as_of=cutoff, payload=payload)
    return dict(inputRows=len(rows), insertedRows=inserted)


def _valid_cached_points(payload, *, expected_watermark, config_hash):
    try:
        require(isinstance(payload, dict) and payload.get("version") == VERSION and
                payload.get("config_hash") == config_hash and
                payload.get("input_watermark") == expected_watermark)
        points = payload.get("points")
        require(isinstance(points, dict) and set(points) == set(INDICATOR_NAMES))
        for point in points.values():
            require(isinstance(point, dict) and type(point.get("ready")) is bool and
                    isinstance(point.get("readiness"), str) and
                    isinstance(point.get("source_revision"), str) and
                    re.fullmatch(r"[0-9a-f]{64}", point["source_revision"]))
            value = point.get("value")
            require(value is None or (type(value) in (int, float) and math.isfinite(value)))
        return points
    except (TypeError, ValueError, KeyError, OverflowError):
        return None


def _read_materialized(db, *, rows, requested_days, entity, source, provider,
                       origin, price_basis, cutoff, config):
    if not requested_days or not has_indicator_materializations(db):
        return {}
    config_hash = digest(config)
    cached = {}
    for date_key in requested_days:
        watermark = _input_watermark(rows, through_day=date_key, entity=entity,
                                     source=source, provider=provider, origin=origin,
                                     price_basis=price_basis, config_hash=config_hash)
        row = db.execute("""SELECT payload FROM indicator_materializations
            WHERE entity=? AND source=? AND provider=? AND origin=? AND price_basis=? AND day=?
              AND indicator_version=? AND config_hash=? AND input_watermark=?
              AND materialized_as_of<=?
            ORDER BY materialized_as_of LIMIT 1""",
            (entity, source, provider, origin, price_basis, date_key, VERSION,
             config_hash, watermark, cutoff)).fetchone()
        if row is None:
            continue
        try:
            payload = decode(row["payload"])
        except (TypeError, ValueError):
            continue
        points = _valid_cached_points(payload, expected_watermark=watermark,
                                      config_hash=config_hash)
        if points is not None:
            cached[date_key] = points
    return cached


def parse_ma_periods(value):
    if value is None:
        return DEFAULT_MA_PERIODS
    require(isinstance(value, str) and re.fullmatch(r"[0-9]{1,3}(?:,[0-9]{1,3}){3}", value))
    periods = tuple(int(part) for part in value.split(","))
    _config(periods)
    return periods


def _ema_seeded(values, period):
    """EMA uses the first full-period SMA seed, then alpha=2/(N+1)."""
    result = [None] * len(values)
    start = 0
    while start < len(values):
        while start < len(values) and values[start] is None:
            start += 1
        end = start
        while end < len(values) and values[end] is not None:
            end += 1
        if end - start >= period:
            seed_end = start + period
            current = sum(values[start:seed_end]) / period
            result[seed_end - 1] = current
            alpha = 2.0 / (period + 1)
            for index in range(seed_end, end):
                current = values[index] * alpha + current * (1.0 - alpha)
                result[index] = current
        start = end
    return result


def _macd(closes):
    fast = _ema_seeded(closes, MACD["fast"])
    slow = _ema_seeded(closes, MACD["slow"])
    line = [None if a is None or b is None else a - b for a, b in zip(fast, slow)]
    signal = _ema_seeded(line, MACD["signal"])
    histogram = [None if a is None or b is None else a - b for a, b in zip(line, signal)]
    return line, signal, histogram


def _rsi(closes):
    """Wilder RSI seeded with the first 14 close changes; signal is SMA(RSI, 9)."""
    period, signal_period = RSI["period"], RSI["signal_period"]
    line = [None] * len(closes)
    gains, losses = [], []
    avg_gain = avg_loss = None
    for index in range(1, len(closes)):
        delta = closes[index] - closes[index - 1]
        gains.append(max(delta, 0.0))
        losses.append(max(-delta, 0.0))
        if index == period:
            avg_gain = sum(gains[:period]) / period
            avg_loss = sum(losses[:period]) / period
        elif index > period:
            avg_gain = (avg_gain * (period - 1) + gains[-1]) / period
            avg_loss = (avg_loss * (period - 1) + losses[-1]) / period
        if index >= period:
            if avg_gain == 0 and avg_loss == 0:
                line[index] = float(RSI["flat_value"])
            elif avg_loss == 0:
                line[index] = 100.0
            elif avg_gain == 0:
                line[index] = 0.0
            else:
                line[index] = 100.0 - 100.0 / (1.0 + avg_gain / avg_loss)
    signal = [None] * len(closes)
    pending = []
    for index, value in enumerate(line):
        if value is None:
            pending = []
        else:
            pending.append(value)
            if len(pending) > signal_period:
                pending.pop(0)
            if len(pending) == signal_period:
                signal[index] = sum(pending) / signal_period
    return line, signal


def _midpoint(rows):
    return (max(item["bar"]["high"] for item in rows) +
            min(item["bar"]["low"] for item in rows)) / 2.0


def _session(payload):
    value = payload.get("session")
    if value is None:
        return None
    require(isinstance(value, dict))
    require(isinstance(value.get("calendar_source"), str) and
            isinstance(value.get("calendar_revision"), str))
    source = token(value.get("calendar_source"))
    revision = token(value.get("calendar_revision"))
    quality = value.get("calendar_quality")
    sequence = value.get("sequence")
    require(quality in ("complete", "partial", "unverified"))
    require(type(sequence) is int and 0 <= sequence <= 10000000)
    result = dict(calendar_source=source, calendar_revision=revision,
                  calendar_quality=quality, sequence=sequence)
    if "exchange_session_close_at" in value:
        try:
            result["exchange_session_close_at"] = instant(value["exchange_session_close_at"])
        except (TypeError, ValueError, OverflowError):
            # A bad optional close cannot make past-session indicators unusable;
            # it simply cannot certify a cutoff-day bar.
            pass
    return result


def _same_day_finality(row, payload, session, provider, entity):
    """Accept cutoff-day bars only with explicit KIS finality and close evidence."""
    finality = payload.get("daily_finality")
    if row["quality"] != "complete" or provider != "KIS" or not isinstance(finality, dict):
        return None
    try:
        require(finality.get("contract_version") == "kis-daily-finality-v1")
        require(finality.get("status") == "final" and finality.get("attested_by") == provider)
        attestation_ref = token(finality.get("attestation_ref"))
        attestation_field = token(finality.get("attestation_field"))
        attestation_value = token(finality.get("attestation_value"))
        response_revision = finality.get("response_revision")
        require(isinstance(response_revision, str) and re.fullmatch(r"[0-9a-f]{64}", response_revision))
        payload_revision = daily_bar_payload_revision(entity, row["day"], "1d", payload)
        require(finality.get("bar_payload_revision") == payload_revision)
        close_at = instant(finality.get("exchange_session_close_at"))
        calendar_source = token(finality.get("exchange_calendar_source"))
        calendar_revision = token(finality.get("exchange_calendar_revision"))
        captured = instant(row["captured"])
        available = instant(row["available"])
        require(local_day(close_at) == row["day"] and close_at <= captured <= available)
        require(session and session["calendar_quality"] == "complete" and
                session["calendar_source"] == calendar_source and
                session["calendar_revision"] == calendar_revision and
                session.get("exchange_session_close_at") == close_at)
    except (TypeError, ValueError, KeyError, OverflowError):
        return None
    return dict(status="source_attested_final", attested_by=provider,
                attestation_ref=attestation_ref, attestation_field=attestation_field,
                attestation_value=attestation_value, response_revision=response_revision,
                bar_payload_revision=payload_revision,
                source_captured_at=captured, available_at=available,
                exchange_session_close_at=close_at,
                calendar_session_close_at=session["exchange_session_close_at"],
                exchange_calendar_source=calendar_source,
                exchange_calendar_revision=calendar_revision)


def _read_rows(db, entity, source, provider, origin, price_basis, cutoff, end_date):
    cutoff = instant(cutoff)
    cutoff_day = local_day(cutoff)
    rows = list(db.execute("""SELECT id,day,source,vintage,origin,quality,captured,available,inserted,payload
        FROM series WHERE entity=? AND slot='1d' AND source=? AND origin=?
          AND day<=? AND day<=? AND available<=? AND inserted<=?
        ORDER BY day,available,captured,inserted,id LIMIT ?""",
        (entity, source, origin, cutoff_day, end_date, cutoff, cutoff, MAX_INPUT_ROWS + 1)))
    require(len(rows) <= MAX_INPUT_ROWS)
    selected = {}
    for row in rows:
        payload = decode(row["payload"])
        require(isinstance(payload, dict))
        # A provisional/unattested cutoff-day bar remains provisional after the
        # session rolls into history.  Do not let midnight silently promote it
        # into a finalized indicator input.
        if "daily_finality" in payload:
            finality = payload["daily_finality"]
            if not isinstance(finality, dict) or finality.get("status") != "final":
                continue
        # Provider and exact adjustment basis are part of the series identity for
        # this request. Other providers/bases are ignored and never substituted.
        if payload.get("provider") != provider or payload.get("price_basis") != price_basis:
            continue
        session = _session(payload)
        finality = None
        if row["day"] == cutoff_day:
            finality = _same_day_finality(row, payload, session, provider, entity)
            if finality is None:
                continue
        volume_status = payload.get("volume_status")
        if volume_status is not None:
            volume_status = token(volume_status)
            require(volume_status in ("reported", "not_reported", "missing_from_source", "unlabeled"))
        bar = None
        if row["quality"] in ("complete", "partial"):
            fields = ("open", "high", "low", "close")
            require(all(type(payload.get(field)) in (int, float) and math.isfinite(payload[field])
                        for field in fields))
            opened, high, low, close = (payload[field] for field in fields)
            volume = payload.get("volume")
            require(volume is None or (type(volume) in (int, float) and
                                       math.isfinite(volume) and volume >= 0))
            require(0 < low <= min(opened, close) <= max(opened, close) <= high)
            bar = dict(open=opened, high=high, low=low, close=close, volume=volume)
        selected[row["day"]] = dict(
            id=row["id"], d=row["day"], source=row["source"], vintage=row["vintage"],
            origin=row["origin"], quality=row["quality"], captured=row["captured"],
            available=row["available"], inserted=row["inserted"], bar=bar, session=session,
            payload_volume_status=volume_status,
            daily_finality=finality,
        )
    return [selected[key] for key in sorted(selected)]


def _point(name, value, ready, readiness, rows, config_hash, source, provider, origin,
           price_basis, plot_date, plot_status, displacement=0, calendar=None):
    used = rows[-1:] if name == "volume" or not rows else rows
    if not used:
        used = []
    if used:
        captured = max(row["captured"] for row in used)
        available = max(row["available"] for row in used)
        source_quality = ("complete" if all(row["quality"] == "complete" for row in used)
                          else "partial")
        row_ids = [row["id"] for row in used]
    else:
        captured = available = None
        source_quality = "missing"
        row_ids = []
    settings = "raw-provider-volume" if name == "volume" else config_hash
    revision = digest([VERSION, source, provider, origin, price_basis, settings,
                       name, row_ids, calendar])
    return dict(value=value, ready=bool(ready), readiness=readiness,
                source_quality=source_quality, source_revision=revision,
                captured_at=captured, available_at=available, t=captured,
                plot_source_date=(used[-1]["d"] if used else None), plot_date=plot_date,
                plot_status=plot_status, displacement_sessions=displacement)


def calculate(rows, *, entity, source, provider, origin, price_basis,
              ma_periods=DEFAULT_MA_PERIODS, requested_days=None,
              materialized_points=None):
    """Calculate values over verified contiguous sessions; never fills a gap."""
    config = _config(tuple(ma_periods))
    config_hash = digest(config)
    cached_points = materialized_points or {}
    calculate_days = (None if requested_days is None
                      else set(requested_days).difference(cached_points))
    # A rolling period only means trading sessions when the source supplies an
    # explicitly complete calendar sequence. Missing/partial calendars produce
    # raw OHLCV but no derived price indicators.
    segments = []
    segment = []
    previous = None
    for row in rows:
        meta = row["session"]
        calendar_ok = bool(meta and meta["calendar_quality"] == "complete")
        same_calendar = (previous is not None and meta is not None and previous["session"] is not None and
                         meta["calendar_source"] == previous["session"]["calendar_source"] and
                         meta["calendar_revision"] == previous["session"]["calendar_revision"] and
                         meta["calendar_quality"] == "complete" and
                         previous["session"]["calendar_quality"] == "complete")
        if same_calendar:
            require(meta["sequence"] > previous["session"]["sequence"])
        adjacent = bool(same_calendar and meta["sequence"] == previous["session"]["sequence"] + 1)
        if not calendar_ok or (segment and not adjacent):
            if segment:
                segments.append(segment)
            segment = []
            if not calendar_ok:
                previous = row
                continue
        if row["bar"] is None:
            if segment:
                segments.append(segment)
                segment = []
            previous = row
            continue
        segment.append(row)
        previous = row
    if segment:
        segments.append(segment)

    calculated = {}
    for segment in segments:
        if calculate_days is not None and not any(row["d"] in calculate_days for row in segment):
            continue
        closes = [float(row["bar"]["close"]) for row in segment]
        macd_line, macd_signal, macd_hist = _macd(closes)
        rsi_line, rsi_signal = _rsi(closes)
        for index, row in enumerate(segment):
            if calculate_days is not None and row["d"] not in calculate_days:
                continue
            prior = segment[:index + 1]
            values = {"volume": row["bar"]["volume"]}
            for ordinal, period in enumerate(config["ma_periods"], 1):
                values[f"ma{ordinal}"] = (sum(item["bar"]["close"] for item in prior[-period:]) / period
                                           if len(prior) >= period else None)
            values["ichimoku_conversion"] = (_midpoint(prior[-ICHIMOKU["conversion"]:])
                                               if len(prior) >= ICHIMOKU["conversion"] else None)
            values["ichimoku_base"] = (_midpoint(prior[-ICHIMOKU["base"]:])
                                         if len(prior) >= ICHIMOKU["base"] else None)
            values["ichimoku_span_a"] = (
                (values["ichimoku_conversion"] + values["ichimoku_base"]) / 2
                if values["ichimoku_conversion"] is not None and values["ichimoku_base"] is not None
                else None)
            values["ichimoku_span_b"] = (_midpoint(prior[-ICHIMOKU["span_b"]:])
                                          if len(prior) >= ICHIMOKU["span_b"] else None)
            span_a, span_b = values["ichimoku_span_a"], values["ichimoku_span_b"]
            values["ichimoku_cloud_top"] = max(span_a, span_b) if span_a is not None and span_b is not None else None
            values["ichimoku_cloud_bottom"] = min(span_a, span_b) if span_a is not None and span_b is not None else None
            values["macd_line"] = macd_line[index]
            values["macd_signal"] = macd_signal[index]
            values["macd_histogram"] = macd_hist[index]
            values["rsi_14"] = rsi_line[index]
            values["rsi_signal_9"] = rsi_signal[index]
            calculated[row["d"]] = (values, prior)

    output = []
    for row in rows:
        if requested_days is not None and row["d"] not in requested_days:
            continue
        raw = row["bar"]
        if row["d"] in cached_points:
            points = cached_points[row["d"]]
        else:
            values, prior = calculated.get(
                row["d"], ({name: None for name in INDICATOR_NAMES}, []))
            if raw is not None:
                values["volume"] = raw["volume"]
            points = {}
            session = row["session"]
            calendar_verified = bool(session and session["calendar_quality"] == "complete" and
                                     row["d"] in calculated)
            for name in INDICATOR_NAMES:
                value = values[name]
                is_raw_volume = name == "volume"
                # Volume is the provider's reported field. Other calculations use
                # only the current contiguous verified source segment.
                if is_raw_volume:
                    used = [row]
                elif name in ("ma1", "ma2", "ma3", "ma4"):
                    period = config["ma_periods"][int(name[2:]) - 1]
                    used = prior[-period:] if prior else []
                elif name == "ichimoku_conversion":
                    used = prior[-ICHIMOKU["conversion"]:] if prior else []
                elif name in ("ichimoku_base", "ichimoku_span_a"):
                    used = prior[-ICHIMOKU["base"]:] if prior else []
                elif name in ("ichimoku_span_b", "ichimoku_cloud_top", "ichimoku_cloud_bottom"):
                    used = prior[-ICHIMOKU["span_b"]:] if prior else []
                else:
                    used = prior
                if not used:
                    used = [row]
                if raw is None:
                    readiness = "missing_bar"
                elif is_raw_volume:
                    if value is None:
                        readiness = "source_value_missing"
                    else:
                        readiness = ("ready" if row["quality"] == "complete"
                                     else "ready_partial_source")
                elif not session or session["calendar_quality"] != "complete":
                    readiness = "session_calendar_unverified"
                elif not calendar_verified:
                    readiness = "session_gap_or_missing_bar"
                elif value is None:
                    readiness = "warming_up"
                elif any(item["quality"] != "complete" for item in prior):
                    readiness = "ready_partial_source"
                else:
                    readiness = "ready"
                cloud = name in ("ichimoku_span_a", "ichimoku_span_b",
                                 "ichimoku_cloud_top", "ichimoku_cloud_bottom")
                plot_status = "future_session_date_not_sourced" if cloud else "same_day"
                points[name] = _point(
                    name, value, readiness in ("ready", "ready_partial_source"), readiness,
                    used, config_hash, source, provider, origin, price_basis,
                    row["d"] if not cloud else None, plot_status,
                    ICHIMOKU["displacement_sessions"] if cloud else 0,
                    calendar=(session if calendar_verified else None))
        output.append(dict(
            d=row["d"], raw=raw, bar_quality=row["quality"], source=source,
            provider=provider, origin=origin, priceBasis=price_basis,
            barFinality=row["daily_finality"],
            rawVolumeStatus=(row["payload_volume_status"] or
                             ("reported" if raw and raw["volume"] is not None
                              else "missing_from_source")),
            vintage=row["vintage"], config=config, config_hash=config_hash,
            version=VERSION, points=points,
        ))
    return output


def read(db, *, entity, source, provider, origin, price_basis, cutoff, start, end,
         ma_periods=DEFAULT_MA_PERIODS, offset=0, limit=30):
    entity, source, provider, origin, price_basis = (
        token(entity), token(source), token(provider), token(origin), token(price_basis))
    require(entity in SUPPORTED)
    require(source == "ohlcv")
    require(provider == "KIS")
    require(price_basis in SUPPORTED[entity])
    require(origin in ("fixture", "late", "reconstructed", "observed"))
    require((origin == "fixture") == (db.execute("SELECT lane FROM config").fetchone()[0] == "fixture"))
    cutoff = instant(cutoff)
    require(cutoff <= now())
    today = local_day(cutoff)
    require(end <= today and start <= end)
    rows = _read_rows(db, entity, source, provider, origin, price_basis, cutoff, end)
    days = [row["d"] for row in reversed(rows) if row["d"] >= start]
    requested = days[offset:offset + limit]
    config = _config(tuple(ma_periods))
    materialized = {}
    if tuple(ma_periods) == DEFAULT_MA_PERIODS:
        materialized = _read_materialized(
            db, rows=rows, requested_days=set(requested), entity=entity,
            source=source, provider=provider, origin=origin,
            price_basis=price_basis, cutoff=cutoff, config=config)
    output = calculate(rows, entity=entity, source=source, provider=provider, origin=origin,
                       price_basis=price_basis, ma_periods=ma_periods,
                       requested_days=set(requested), materialized_points=materialized)
    return dict(
        items=list(reversed(output)),
        itemsNext=offset + limit if len(days) > offset + limit else None,
        inputReadiness=("no_matching_input" if not rows else
                        "session_calendar_verified" if any(row["session"] and
                            row["session"]["calendar_quality"] == "complete" for row in rows)
                        else "session_calendar_unverified"),
        inputBars=len(rows), version=VERSION,
        config=config, configHash=digest(config),
        settingsStatus=("default_assumption_not_screenshot_confirmed"
                        if tuple(ma_periods) == DEFAULT_MA_PERIODS else "explicit_request"),
    )
