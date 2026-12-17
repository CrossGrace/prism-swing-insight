"""Stored #94 points only. The public indicators.read fallback computes on misses."""
from .store import decode, digest, instant, local_day, require


class SingleBar:
    """Give the canonical row evaluator only a cutoff-filtered candidate."""

    def __init__(self, row):
        self.row = row

    def execute(self, sql, bindings):
        require("FROM series" in sql)
        return [self.row]


def evaluate(engine, row, body, cut):
    entity, origin, basis = row["entity"], row["origin"], body["price_basis"]
    require("priceBasis" not in body)
    require(origin in ("fixture", "late", "observed", "reconstructed"))
    bars = engine._read_rows(SingleBar(row), entity, "ohlcv", "KIS", origin, basis, cut, row["day"])
    require(bars and bars[0]["session"])
    bar = bars[0]
    close = bar["session"].get("exchange_session_close_at")
    if "exchange_session_close_at" in body["session"]:
        require(close)
        require(local_day(close) == row["day"] and close <= row["captured"])
    elif local_day(row["captured"]) == row["day"]:
        require(engine._same_day_finality(row, body, bar["session"], "KIS", entity))
    return bar


def checked_day(db, engine, scope, rows, segment, config, config_hash, known, cut, receipts):
    d = rows[-1]["d"]
    watermark = engine._input_watermark(rows, through_day=d, config_hash=config_hash, **scope)
    identity = (scope["entity"], scope["source"], scope["provider"], scope["origin"],
                scope["price_basis"], d, engine.VERSION, config_hash, watermark)
    cached = db.execute("""SELECT id,materialized_as_of,payload FROM indicator_materializations
        WHERE entity=? AND source=? AND provider=? AND origin=? AND price_basis=? AND day=?
          AND indicator_version=? AND config_hash=? AND input_watermark=?
          AND materialized_as_of<=?""", (*identity, cut)).fetchone()
    require(cached and cached["id"] == digest(["indicator-materialization-v1", *identity]))
    at = cached["materialized_as_of"]
    require(instant(at) == at and known <= at)
    receipts.charge(cached["payload"])
    payload = decode(cached["payload"])
    points = engine._valid_cached_points(payload, expected_watermark=watermark, config_hash=config_hash)
    require(points and payload["config"] == config and
            set(payload) == {"version", "config", "config_hash", "input_watermark", "points"})
    # Verify each revision with #94's provenance constructor. No price calculation.
    periods = {f"ma{i}": p for i, p in enumerate(config["ma_periods"], 1)}
    cloud = ("ichimoku_span_a", "ichimoku_span_b", "ichimoku_cloud_top", "ichimoku_cloud_bottom")
    periods.update(dict.fromkeys(cloud, config["ichimoku"]["span_b"]))
    periods.update(ichimoku_conversion=config["ichimoku"]["conversion"],
                   ichimoku_base=config["ichimoku"]["base"], ichimoku_span_a=config["ichimoku"]["base"])
    output = []
    for name in engine.INDICATOR_NAMES:
        p = points[name]
        ready, state = p["ready"], p["readiness"]
        require(state in ("ready", "ready_partial_source", "warming_up", "source_value_missing",
                          "session_calendar_unverified", "session_gap_or_missing_bar"))
        require(ready == (state in ("ready", "ready_partial_source")) == (p["value"] is not None))
        used = segment[-periods.get(name, len(segment)):] or rows[-1:]
        expected = engine._point(name, p["value"], ready, state, used, config_hash,
                                 "ohlcv", "KIS", scope["origin"], scope["price_basis"],
                                 None if name in cloud else d,
                                 "future_session_date_not_sourced" if name in cloud else "same_day",
                                 config["ichimoku"]["displacement_sessions"] if name in cloud else 0,
                                 rows[-1]["session"] if segment else None)
        require(p == expected)
        output.append(dict(expected, entity=scope["entity"], source="ohlcv", provider="KIS",
                           origin=scope["origin"], priceBasis=scope["price_basis"], d=d, indicator=name,
                           version=engine.VERSION, config_hash=config_hash, materializedAt=at,
                           inputWatermark=watermark, barId=rows[-1]["id"]))
    return output


def stored(db, engine, entity, daily, start, cut, receipts):
    from .asof import INVALID, Rejected, check_time

    config = engine._config(engine.DEFAULT_MA_PERIODS)
    config_hash = digest(config)
    groups, output, withheld = {}, [], 0
    for b in daily:
        if b["id"] in receipts.canonical:
            groups.setdefault((b["origin"], b["priceBasis"]), []).append(b)
    for (origin, basis), bars in sorted(groups.items()):
        scope = dict(entity=entity, source="ohlcv", provider="KIS", origin=origin, price_basis=basis)
        rows, segment, known = [], [], ""
        for b in bars:
            check_time(receipts.deadline)
            row = receipts.canonical[b["id"]]
            rows.append(row)
            known = max(known, b["available"], b["receiptAt"])
            session = row["session"]
            if segment:
                prev = segment[-1]["session"]
                if (session["sequence"] != prev["sequence"] + 1 or
                        any(session[k] != prev[k] for k in ("calendar_source", "calendar_revision"))):
                    segment = []
            if session["calendar_quality"] == "complete":
                segment.append(row)
            else:
                segment = []
            if row["d"] < start:
                continue
            if len(output) + withheld + len(engine.INDICATOR_NAMES) > 30000:
                raise Rejected("indicator_limit")
            try:
                require(len(rows) <= engine.MAX_INPUT_ROWS)
                output.extend(checked_day(db, engine, scope, rows, segment, config, config_hash,
                                          known, cut, receipts))
            except INVALID:
                withheld += len(engine.INDICATOR_NAMES)
    output.sort(key=lambda p: (p["d"], p["origin"], p["priceBasis"]))
    return output, withheld
