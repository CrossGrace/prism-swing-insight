"""Offline, opt-in integration with the separately held WS0018 archive."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from contextlib import closing

import pytest

from mi_service.api import query
from mi_service.kis_archive import import_kis, SNAPSHOT
from mi_service.store import connect, instant


def test_unverified_snapshot(tmp_path):
    source = tmp_path / "input.sqlite"
    source.write_bytes(b"unverified")
    with pytest.raises(ValueError):
        import_kis(tmp_path / "db", source)
    assert not (tmp_path / "db").exists()


@pytest.mark.skipif(not os.getenv("MI_KIS_SNAPSHOT"), reason="requires reviewed offline archive")
def test_real_kis_snapshot(tmp_path):
    source = Path(os.environ["MI_KIS_SNAPSHOT"])
    root = tmp_path / "db"

    def cli(*args):
        return subprocess.check_output([sys.executable, "-B", "-m", "mi_service", "--root",
                                        root, *args], env={"PATH": os.defpath}, timeout=6)

    cli("init", "--lane", "archive")
    for expected in (360, 0):
        result = json.loads(cli("import-kis", source))
        assert result == dict(inserted=expected, verified=360, snapshot=SNAPSHOT)
    with connect(root) as db, closing(sqlite3.connect(source.resolve().as_uri()+"?immutable=1&mode=ro",
                                                       uri=True)) as src:
        assert db.execute("SELECT count(*) FROM receipts WHERE status='complete'").fetchone()[0] == 360
        assert db.execute("SELECT count(*) FROM records").fetchone()[0] == 360
        for key in ("010060", "KOSPI", "KOSDAQ"):
            stock = key == "010060"
            table, field = ("daily_bars", "ticker") if stock else ("index_daily_bars", "series_key")
            originals = src.execute(f"""SELECT observation_date,open_price,high_price,low_price,
                close_price,volume,received_at_kst FROM {table} WHERE {field}=? ORDER BY observation_date""",
                                    (key,)).fetchall()
            params = dict(entity="KR.010060" if stock else "INDEX."+key, source="ohlcv", origin="late",
                          priceBasis="unadjusted" if stock else "index_reported", provider="KIS",
                          limit=100, maPeriods="5,20,61,121")
            assert query(db, "indicators", dict(params, asOf="2026-12-17T08:59:59+09:00"))["inputBars"] == 0
            items = [item for offset in (0, 100) for item in
                     query(db, "indicators", dict(params, offset=offset))["items"]][::-1]
            assert len(items) == len(originals) == 120 and items[-1]["d"] == "2026-09-10"
            for i, (item, row) in enumerate(zip(items, originals)):
                assert item["d"] == row[0] and item["session"]["sequence"] == i
                assert tuple(item["raw"][k] for k in ("open", "high", "low", "close", "volume")) == row[1:6]
                assert instant(row[6]) == item["captured"] <= item["available"]
                for j, n in enumerate((5, 20, 61, 121), 1):
                    point = item["points"][f"ma{j}"]
                    assert point["plot_date"] == row[0] and point["ready"] == (i+1 >= n)
                    if point["ready"]:
                        assert point["value"] == pytest.approx(sum(r[4] for r in originals[i+1-n:i+1])/n)
                    else:
                        assert point["value"] is None
        assert db.total_changes == 0
    assert hashlib.sha256(source.read_bytes()).hexdigest() == SNAPSHOT
