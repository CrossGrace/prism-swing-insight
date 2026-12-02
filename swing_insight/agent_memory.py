"""As-of retrieval of completed, operator-reviewed OCI trade memories."""

from __future__ import annotations

import json
import math
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_FIELDS = (
    "id", "ticker", "pattern", "regime", "entry_strategy", "relative_volume", "vwap_distance_pct",
    "outcome", "lesson", "sample_count", "completed_at", "reviewed_at", "expires_at", "decision_id",
)


def _timestamp(value: str) -> str:
    parsed = datetime.fromisoformat(value)
    if parsed.utcoffset() is None:
        raise ValueError("Memory timestamps require timezone offsets.")
    return parsed.astimezone(timezone.utc).isoformat(timespec="microseconds")


def normalize_memory(value: dict[str, Any]) -> dict:
    item = {key: value[key] for key in _FIELDS}
    if item["ticker"] != "010060" or not all(
        isinstance(item[key], str) and 0 < len(item[key].strip()) <= 800
        for key in ("id", "pattern", "regime", "entry_strategy", "outcome", "lesson", "decision_id")
    ):
        raise ValueError("Invalid memory identity or text.")
    if not all(item[key] is None or (type(item[key]) in (int, float) and math.isfinite(item[key]))
               for key in ("relative_volume", "vwap_distance_pct")):
        raise ValueError("Invalid numeric memory context.")
    if type(item["sample_count"]) is not int or item["sample_count"] <= 0:
        raise ValueError("Sample count must be positive.")
    for key in ("completed_at", "reviewed_at", "expires_at"):
        item[key] = _timestamp(item[key])
    if not item["completed_at"] <= item["reviewed_at"] < item["expires_at"]:
        raise ValueError("Memory review and expiry must follow trade completion.")
    return item


class SwingMemory:
    def __init__(self, path: Path):
        self.path = path
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute("""CREATE TABLE IF NOT EXISTS swing_memory_items (
                id TEXT PRIMARY KEY, ticker TEXT NOT NULL, regime TEXT NOT NULL, strategy TEXT NOT NULL,
                completed_at TEXT NOT NULL, reviewed_at TEXT NOT NULL, expires_at TEXT NOT NULL,
                payload TEXT NOT NULL
            )""")
            connection.execute("""CREATE INDEX IF NOT EXISTS swing_memory_items_as_of
                ON swing_memory_items(ticker, regime, strategy, reviewed_at DESC)
            """)

    def register(self, raw_item: dict) -> None:
        item = normalize_memory(raw_item)
        payload = json.dumps(item, ensure_ascii=False, sort_keys=True, allow_nan=False)
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            old = connection.execute("SELECT payload FROM swing_memory_items WHERE id = ?", (item["id"],)).fetchone()
            if old:
                if old[0] != payload:
                    raise ValueError("The memory ID is already bound to different evidence.")
                return
            connection.execute("INSERT INTO swing_memory_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)", (
                item["id"], item["ticker"], item["regime"], item["entry_strategy"],
                item["completed_at"], item["reviewed_at"], item["expires_at"], payload,
            ))

    def similar(self, *, as_of: str, regime: str, strategy: str) -> list[dict]:
        cutoff = _timestamp(as_of)
        with closing(sqlite3.connect(self.path)) as connection:
            rows = connection.execute("""SELECT payload FROM swing_memory_items
                WHERE ticker = '010060' AND regime = ? AND strategy = ?
                AND completed_at < ? AND reviewed_at < ? AND expires_at > ?
                ORDER BY reviewed_at DESC, id LIMIT 5""", (regime, strategy, cutoff, cutoff, cutoff)).fetchall()
        result = []
        for (payload,) in rows:
            item = json.loads(payload)
            result.append({**item, "complete": True, "available_at": item["reviewed_at"]})
        return result
