"""A failed report must not strand accepted provider points."""
import json
import os
import subprocess
import sys

from mi_service.tests.test_collect import DAY, read, root, run, sample
from mi_service.store import connect


def normalize(root, *flags, ok=True):
    result = subprocess.run([sys.executable, "-B", "-m", "mi_service", "--root", root,
                             "normalize-fred", "--day", DAY, *flags], timeout=5,
                            capture_output=True, env={"PATH": os.environ["PATH"]})
    assert result.returncode == (0 if ok else 1)
    if ok:
        return json.loads(result.stdout)


def test_normalize_incomplete_pair(root):
    data = sample()
    data["responses"]["GLOBAL"] = "timeout"
    assert run(root, data, ok=False)["status"] == "incomplete"
    before = read(root, "receipts?limit=100")["items"]
    normalize(root, "--archive", ok=False)
    result = normalize(root)
    assert result["inserted"] == len(result["receipts"]) == 9
    assert result["missing"] == [] and not result["decisionEligible"] and result["requests"] == 0
    assert normalize(root)["inserted"] == 0
    assert before == read(root, "receipts?limit=100")["items"]
    assert not read(root)["current"]
    chart = "chart?entity=FRED.NASDAQCOM"
    assert not read(root, chart+"&asOf="+DAY+"T00:00:00Z")["items"]
    row, = read(root, chart)["items"]
    assert row["captured"] == row["payload"]["capturedAt"] < row["available"]
    assert row["payload"]["publishedAt"] is None and row["origin"] == "fixture"
    data["responses"]["GLOBAL"] = sample()["responses"]["GLOBAL"]
    assert run(root, data, "--retry")["status"] == "complete"
    with connect(root) as db:
        assert db.execute("SELECT count(*) FROM series").fetchone()[0] == 9


def test_bad_receipt_rolls_back(root):
    data = sample()
    data["responses"]["GLOBAL"] = "timeout"
    run(root, data, ok=False)
    with connect(root, write=True) as db, db:
        db.execute("""UPDATE daily_attempt_v1 SET received_at='2099-01-01T00:00:00.000000+00:00'
                      WHERE seq=(SELECT max(seq) FROM receipts WHERE status='complete')""")
    normalize(root, ok=False)
    with connect(root) as db:
        assert db.execute("SELECT count(*) FROM series").fetchone()[0] == 0
