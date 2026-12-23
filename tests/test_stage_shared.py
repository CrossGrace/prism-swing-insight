"""Stage reads the production data and can never write it."""
import os
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

STAGE = Path(__file__).resolve().parents[1] / "deploy/stage"
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(os.getuid() == 0, reason="root ignores folder permissions")

PY_READ = ("import sqlite3,sys\n"
           "with sqlite3.connect('file:'+sys.argv[1]+'?mode='+sys.argv[2],uri=True) as db:\n"
           "    if sys.argv[2]=='rw': db.execute('INSERT INTO t VALUES(9)')\n"
           "    print(db.execute('SELECT count(*) FROM t').fetchone()[0])\n")
JS_READ = ("import {DatabaseSync} from 'node:sqlite';\n"
           "const db=new DatabaseSync(process.argv[2],{readOnly:process.argv[3]==='ro'});\n"
           "if(process.argv[3]==='rw') db.exec('INSERT INTO t VALUES(9)');\n"
           "console.log(db.prepare('SELECT count(*) AS n FROM t').get().n);\n")


@pytest.fixture
def store(tmp_path):
    """A WAL database whose last writer closed (-wal and -shm are gone) in an unwritable folder."""
    folder = tmp_path / "store"
    folder.mkdir()
    file = folder / "mi.sqlite3"
    db = sqlite3.connect(file)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("CREATE TABLE t(x)")
    db.executemany("INSERT INTO t VALUES(?)", [(1,), (2,)])
    db.commit()
    db.close()
    assert os.listdir(folder) == ["mi.sqlite3"]
    folder.chmod(0o500)
    yield file
    folder.chmod(0o700)


def run_python(tmp_path, store, mode, shim=True):
    (tmp_path / "reader.py").write_text(PY_READ)
    command = [str(STAGE / "stage_sqlite.py"), "reader"] if shim else ["reader.py"]
    return subprocess.run([sys.executable, "-B", *command, str(store), mode], cwd=tmp_path, capture_output=True, text=True)


def run_node(tmp_path, store, mode, shim=True):
    if not NODE or subprocess.run([NODE, "-e", "require('node:sqlite')"], capture_output=True).returncode:
        pytest.skip("node:sqlite is not available")
    script = tmp_path / "reader.mjs"
    script.write_text(JS_READ)
    extra = ["--import=" + str(STAGE / "stage-sqlite.mjs")] if shim else []
    return subprocess.run([NODE, *extra, str(script), str(store), mode], capture_output=True, text=True)


@pytest.mark.parametrize("run", [run_python, run_node])
def test_reads_after_the_last_writer_closed(tmp_path, store, run):
    assert run(tmp_path, store, "ro", shim=False).returncode, "the trap this shim exists for"
    result = run(tmp_path, store, "ro")
    assert (result.returncode, result.stdout) == (0, "2\n"), result.stderr
    assert os.listdir(store.parent) == ["mi.sqlite3"]


@pytest.mark.parametrize("run", [run_python, run_node])
def test_a_leftover_wal_is_an_error_not_an_old_answer(tmp_path, store, run):
    store.parent.chmod(0o700)
    (store.parent / "mi.sqlite3-wal").write_bytes(b"x")
    (store.parent / "mi.sqlite3-wal").chmod(0)
    store.parent.chmod(0o500)
    assert run(tmp_path, store, "ro").returncode


@pytest.mark.parametrize("run", [run_python, run_node])
def test_writing_and_missing_files_still_fail(tmp_path, store, run):
    store.chmod(0o400)
    assert run(tmp_path, store, "rw").returncode
    assert run(tmp_path, store.with_name("none.sqlite3"), "ro").returncode


def test_the_launcher_refuses_writable_production_data(tmp_path):
    (tmp_path / ".local/state/prism-watchlist").mkdir(parents=True)
    (tmp_path / "stage/main").mkdir(parents=True)
    result = subprocess.run(["bash", str(STAGE / "run-shared-stage.sh"), str(tmp_path / "stage")],
                            env={"PATH": os.environ["PATH"], "HOME": str(tmp_path),
                                 "PRISM_CHART_ARCHIVE": str(tmp_path / "chart")}, capture_output=True, text=True)
    assert result.returncode == 78 and "writable" in result.stderr
    assert os.listdir(tmp_path / "stage") == ["main"]


def test_the_launcher_passes_no_way_to_the_broker_or_a_policy_change():
    script = (STAGE / "run-shared-stage.sh").read_text()
    assert "PRISM_EQUITY_PYTHON=" not in script and "PRISM_PAPER_PYTHON=" not in script
    unit = (STAGE / "prism-local-stage.service").read_text()
    assert "ReadOnlyPaths=%h\n" in unit and "ReadWritePaths=%h/prism-mi/stages/STAGE\n" in unit
