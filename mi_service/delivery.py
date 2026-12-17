"""One offline delivery or calendar check. No scheduler, credentials or transport."""
import argparse
import math
import os
from pathlib import Path
import re
import sqlite3
from urllib.parse import urlsplit

from .imports import FRED, check_tree, editorial, reconstructed
from .providers import Job, normalize
from .store import connect, day, decode, digest, encode, instant, lane, local_day, now, put, require, token

OCI = "KR.010060"


def due_state(due_at, announced_at, checked):
    # A planned release is not proof of publication. A known publication wins.
    if announced_at is not None:
        require(announced_at <= checked)
        return "due"
    if due_at is None:
        return "unknown"
    return "due" if due_at <= checked else "not_due"


def check_markers(obj, received, fixture):
    if isinstance(obj, list):
        for value in obj:
            check_markers(value, received, fixture)
    if isinstance(obj, dict):
        for key, value in obj.items():
            field = key.lower().replace("_", "")
            if field in ("receivedat", "insertedat", "updatedat", "announcedat") and value is not None:
                require(instant(value) <= received)
            if not fixture and field in ("stagemock", "mocklabel", "generated"):
                require(not value)
            if not fixture and field in ("provider", "source", "sourceclass", "lane", "mode", "origin", "phase"):
                require(not isinstance(value, str) or not re.match(
                    r"^(mock|fixture|synthetic|simulation|generated|demo)(?:[. _-]|$)", value.strip(), re.I))
            check_markers(value, received, fixture)


def text(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= 4000


def save_pair(db, body, date, received, fixture):
    # Only accept complete, attributed editorial inputs. Never compose them from chart rows.
    require(isinstance(body, list) and len(body) == 2 and all(isinstance(r, dict) for r in body))
    market, stock = body
    require("ticker" not in market and stock["ticker"] == OCI[3:])
    for row in body:
        require(row["report_date"] == date and row["phase"] == "late")
        require(not row.get("partial") and not row.get("failed") and
                row.get("status", "complete") == "complete")
        require(local_day(instant(row.get("collected_at") or row["captured_at"])) >= date)
    require(isinstance(market["indicators"], list) and market["indicators"])
    for item in market["indicators"]:
        require(text(item["source"]) and day(item["observationDate"]) <= date and
                type(item["value"]) in (float, int) and math.isfinite(item["value"]) and
                item.get("status") not in ("missing", "error"))
    require(isinstance(stock["sections"], list) and stock["sections"])
    for section in stock["sections"]:
        require(text(section["summary"]) and isinstance(section["sources"], list) and section["sources"])
        for citation in section["sources"]:
            require(text(citation["url"]) and not urlsplit(citation["url"]).query)
    for row in body:
        editorial(db, row, fixture, received_at=received)


def save_body(db, event, received, fixture):
    kind, entity, date = event["kind"], event["entity"], event["day"]
    body = event["body"]
    # FRED's observation date is a reference period, not the time of release.
    # Keep every other time guard, including any explicit publication metadata.
    metadata = body
    if kind == "fred":
        metadata = dict(body, observations=[
            {k: v for k, v in row.items() if k != "date"} for row in body["observations"]])
    times = []
    check_tree(metadata, fixture, times)
    require(all(t <= received for t in times))
    check_markers(body, received, fixture)
    if kind == "daily_pair":
        save_pair(db, body, date, received, fixture)
        return "complete"
    target = entity.removeprefix("FRED.") if kind == "fred" else entity
    job = Job(kind, target, date, event["vintage"], "daily" if kind == "fred" else "1d")
    job.validate()
    normalized = normalize(job, body)
    if not normalized:
        return "missing"
    _, target, slot, payload = normalized
    require(target == entity)
    if kind == "ohlcv":
        basis = body.get("priceBasis", "unknown")
        require(basis in ("raw", "adjusted", "unknown"))
        if basis != "unknown":
            payload["priceBasis"] = basis
    # File delivery is retrospective, including files received on the observation day.
    if event.get("announced_at") is not None:
        payload["publishedAt"] = instant(event["announced_at"])
    origin = "reconstructed" if reconstructed(body) else "late"
    put(db, "series", entity, date, kind, job.vintage, "fixture" if fixture else origin,
        received, received, payload, slot)
    return "complete"


def deliver(db, event, *, fixture=True):
    require((lane(db) == "fixture") == fixture)
    require(isinstance(event, dict) and set(event) <= {
        "kind", "entity", "day", "vintage", "due_at", "announced_at", "body"})
    kind, entity = event["kind"], token(event["entity"])
    date, vintage = day(event["day"]), token(event["vintage"])
    if kind == "fred":
        require(entity.startswith("FRED.") and entity[5:] in FRED)
        # Monthly observations have a reference month, not a new daily slot.
        if entity in ("FRED.CPIAUCSL", "FRED.UNRATE"):
            require(date.endswith("-01"))
    else:
        require(kind in ("ohlcv", "daily_pair") and entity == OCI)
    checked = now()
    due = instant(event["due_at"]) if event.get("due_at") is not None else None
    announced = instant(event["announced_at"]) if event.get("announced_at") is not None else None
    state = due_state(due, announced, checked)
    received = checked if "body" in event else None
    job = digest(["delivery.v1", kind, entity, date, vintage])
    fingerprint = digest(dict(event, due_at=due, announced_at=announced))
    with db:
        db.execute("BEGIN IMMEDIATE")
        # Optional extension, created only by this explicit writer. Old receipt rows are untouched.
        db.execute("""CREATE TABLE IF NOT EXISTS receipt_delivery_v1(
            seq INTEGER PRIMARY KEY REFERENCES receipts(seq), kind TEXT NOT NULL, entity TEXT NOT NULL,
            due_state TEXT NOT NULL, due_at TEXT, announced_at TEXT, received_at TEXT,
            fingerprint TEXT NOT NULL)""")
        prior = db.execute("""SELECT r.status,d.fingerprint FROM receipts r
            JOIN receipt_delivery_v1 d USING(seq) WHERE r.job=? ORDER BY seq DESC LIMIT 1""",
                           (job,)).fetchone()
        if prior and prior["status"] == "complete":
            require(fingerprint == prior["fingerprint"] or received is None)
            return {"status": "complete", "duplicate": True, "due_state": "due"}
        if received is None:
            status = "missing" if state == "due" else state
            reason = "no_delivery" if state == "due" else "schedule"
        else:
            db.execute("SAVEPOINT delivery")
            try:
                require(state == "due" and date <= local_day(received))
                status = save_body(db, event, received, fixture)
                reason = "no_data" if status == "missing" else "accepted"
            except (ValueError, TypeError, KeyError, AttributeError, IndexError, OverflowError,
                    RecursionError, sqlite3.IntegrityError):
                db.execute("ROLLBACK TO delivery")
                status, reason = "error", "invalid_delivery"
            db.execute("RELEASE delivery")
        seq = db.execute("""INSERT INTO receipts(job,source,target,day,vintage,at,status,reason,units)
            VALUES (?,'delivery.v1','import',?,?,?,?,?,0)""",
            (job, date, vintage, now(), status, reason)).lastrowid
        db.execute("INSERT INTO receipt_delivery_v1 VALUES (?,?,?,?,?,?,?,?)",
                   (seq, kind, entity, state, due, announced, received, fingerprint))
        return dict(status=status, due_state=state, seq=seq)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--archive", action="store_true")
    parser.add_argument("file", type=Path)
    args = parser.parse_args()
    require(args.file.is_file() and not args.file.is_symlink())
    with args.file.open("rb") as f:
        raw = f.read(1024 * 1024 + 1)
    require(len(raw) <= 1024 * 1024)
    event = decode(raw)
    with connect(args.root, write=True) as db:
        result = deliver(db, event, fixture=not args.archive)
    print(encode(result))
    if result["status"] == "error":
        raise SystemExit(1)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, TypeError, KeyError, OSError, OverflowError, RecursionError, sqlite3.Error):
        raise SystemExit("MI delivery rejected") from None
