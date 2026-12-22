"""Offline regression tests for chart-only observations."""
import json
from datetime import date, timedelta
from urllib.error import HTTPError

import pytest

from tools import display_fred_history as fred


@pytest.fixture
def source(tmp_path, monkeypatch):
    changes = {}
    monkeypatch.setenv("PRISM_DISPLAY_FRED_ROOT", str(tmp_path))
    monkeypatch.setattr(fred, "stamp", lambda: "2026-12-21T23:12:00Z")

    def get(code, start, end):
        assert start == (date(2025, 12, 1) if code in ('CPIAUCSL', 'UNRATE') else date(2025, 11, 17))
        assert end == date(2026, 12, 21 if code in ("SP500", "NASDAQCOM", "VIXCLS") else 22)
        if isinstance(changes.get(code), Exception):
            raise changes[code]
        rows = [f"observation_date,{code}"]
        for i in range((end - start).days + 1):
            day = start + timedelta(days=i)
            if code in ("CPIAUCSL", "UNRATE") and day.day != 1:
                continue
            value = changes.get(code, {}).get(day.isoformat(), str(100 + i))
            rows.append(f"{day},{value}")
        return ("\n".join(rows) + "\n").encode()

    monkeypatch.setattr(fred, "download", get)
    return changes, tmp_path / "history.json"


def test_chart_observations_and_corrections(source):
    changes, path = source
    changes["SP500"] = {"2026-12-20": "", "2026-12-19": ".", "2026-12-18": "7301.33"}
    assert fred.main() == 0
    data = json.loads(path.read_text())
    assert len(data["series"]) == 9
    assert data["version"] == 1 and data["checkedAt"] == fred.stamp()
    assert data["series"]["FRED.SP500"]["rows"][1] == {"date": "2026-12-18", "value": 7301.33}
    assert len(data["series"]["FRED.NASDAQCOM"]["rows"]) == 400
    changes["SP500"]["2026-12-18"] = "7301.34"
    assert fred.main() == 0
    assert json.loads(path.read_text())["series"]["FRED.SP500"]["rows"][1]["value"] == 7301.34
    assert path.stat().st_mode & 0o777 == 0o600


def test_incomplete_series_cannot_erase_history(source, monkeypatch, capsys):
    changes, path = source
    assert fred.main() == 0
    before = json.loads(path.read_text())["series"]
    monkeypatch.setattr(fred, "stamp", lambda: "2026-12-22T05:45:00Z")
    changes.update(NASDAQCOM={"2026-12-21": ""}, SP500=TimeoutError("PRIVATE"),
                   VIXCLS=HTTPError("PRIVATE", 429, "PRIVATE", {}, None),
                   DGS2={"2026-12-10": "inf"}, DGS10={"2026-12-22": "4.98"})
    assert fred.main() == 1
    assert "PRIVATE" not in capsys.readouterr().out
    after = json.loads(path.read_text())["series"]
    for code, error in [("NASDAQCOM", "partial"), ("SP500", "network"), ("VIXCLS", "http"), ("DGS2", "invalid")]:
        key = "FRED." + code
        assert after[key] == dict(before[key], error=error)
    assert after["FRED.DGS10"]["rows"][0]["value"] == 4.98
    assert after["FRED.DGS10"]["received"] == fred.stamp()
    changes.clear()
    assert fred.main() == 0


@pytest.mark.parametrize("body", ["wrong,SP500\n", "observation_date,VIXCLS\n",
    "observation_date,SP500\n2026-12-22,3\n", "observation_date,SP500\n2026-12-20,3\n2026-12-20,2\n",
    "observation_date,SP500\n2026-12-15,NaN\n", "observation_date,SP500\n2026-12-17,0\n"])
def test_reject_wrong_series_dates_and_numbers(body):
    with pytest.raises(ValueError):
        fred.parse(body.encode(), "SP500", date(2025, 11, 17), date(2026, 12, 21))


def test_no_known_data_or_untrusted_output(source, monkeypatch):
    changes, path = source
    changes["SP500"] = OSError()
    assert fred.main() == 1
    assert json.loads(path.read_text())["series"]["FRED.SP500"] == dict(error="network", received=None, rows=[])
    path.write_text("not json")
    assert fred.main() == 2 and path.read_text() == "not json"
    path.unlink()
    path.symlink_to("target")
    assert fred.main() == 2 and path.is_symlink()
    monkeypatch.delenv("PRISM_DISPLAY_FRED_ROOT")
    assert fred.main() == 2


def test_atomic_publish_failure(source, monkeypatch):
    _, path = source
    assert fred.main() == 0
    old = path.read_bytes()

    def fail(*args):
        raise OSError()

    monkeypatch.setattr(fred.os, "replace", fail)
    assert fred.main() == 2 and path.read_bytes() == old
    assert list(path.parent.iterdir()) == [path]


def test_initial_short_feed_and_clock_rollback(source, monkeypatch):
    changes, path = source
    changes["SP500"] = {(date(2025, 11, 17) + timedelta(days=i)).isoformat(): "" for i in range(50)}
    assert fred.main() == 1
    old = path.read_bytes()
    assert json.loads(old)["series"]["FRED.SP500"] == dict(received=None, error="partial", rows=[])
    monkeypatch.setattr(fred, "stamp", lambda: "2026-12-21T23:00:00Z")
    assert fred.main() == 2 and path.read_bytes() == old


def test_request_is_fixed_bounded_and_does_not_follow_redirects(monkeypatch):
    from io import BytesIO

    class Fake:
        def open(self, url, timeout):
            assert url == "https://fred.stlouisfed.org/graph/fredgraph.csv?id=SP500&cosd=2025-11-17&coed=2026-12-21"
            assert 0 < timeout <= 15
            response = BytesIO(b"x" * 70000)
            response.status = 200
            return response

    def opener(handler):
        assert isinstance(handler, fred.NoRedirect)
        assert handler.redirect_request(None, None, 302, None, {}, "https://example.org/") is None
        return Fake()

    monkeypatch.setattr(fred, "build_opener", opener)
    raw = fred.download("SP500", date(2025, 11, 17), date(2026, 12, 21))
    assert len(raw) == 65537
    with pytest.raises(ValueError):
        fred.parse(raw, "SP500", date(2025, 11, 17), date(2026, 12, 21))
