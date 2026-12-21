"""Bounded WSL service tests. Only synthetic repos, calendars and databases."""
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="WSL Linux service")

ROOT = Path(__file__).resolve().parents[1]


def seed(root, role):
    directory = root / "4_local_database"
    directory.mkdir(parents=True)
    with sqlite3.connect(directory / "prism.sqlite") as db:
        db.execute("CREATE TABLE prism_records(table_name TEXT, record_key TEXT, value_json TEXT, PRIMARY KEY(table_name, record_key))")
        db.execute("INSERT INTO prism_records VALUES (?, ?, ?)", ("prism_market_intelligence_reports", '["010060","2025-12-10"]',
                   json.dumps(dict(ticker="010060", report_date="2025-12-10", provider=role, sections=[]))))


@pytest.fixture
def lanes(tmp_path, request):
    base = tmp_path / "services"
    prod = tmp_path / "existing"
    seed(prod, "prod")
    seed(base / "stage-data", "stage")
    # Substitute only the socket boundary. Exercise the actual dashboard request listener.
    (tmp_path / "listen.mjs").write_text("""
import {Server} from 'node:http';
Server.prototype.listen = function(port, host) {
  if (process.env.FRED_API_KEY || process.env.PRISM_MI_CUTOVER) throw Error('secret forwarded');
  this.emit('request', {method:'GET',headers:{host},url:'/api/market-intelligence?ticker=010060&date=2025-12-10'},
    {writeHead(status){this.status=status},end(body){
      console.log(JSON.stringify([host,port,this.status,JSON.parse(body).report.provider]));
    }});
};
""")
    wrapper = tmp_path / "node"
    wrapper.write_text(f"""#!/bin/sh
exec "{shutil.which('node')}" --import "{tmp_path / 'listen.mjs'}" "$@"
""")
    wrapper.chmod(0o700)
    result = {}
    for role, branch in (("stage", "main"), ("prod", "release")):
        cwd = base / branch
        for folder in ("tools", "dashboard/swing", "server", "deploy", "tests"):
            for source in (ROOT / folder).rglob("*.mjs"):
                if folder == "tests" and source.name != "local-mi-schedule.test.mjs":
                    continue
                target = cwd / source.relative_to(ROOT)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, target)
        shutil.copyfile(ROOT / "deploy/local-mi.py", cwd / "deploy/local-mi.py")
        # Stand-in for the separately delivered dashboard reader in launcher tests.
        if getattr(request, "param", False):
            (cwd / "server/handlers/mi-reader.mjs").touch()
        (cwd / "tools/market_intelligence_calendar.py").write_text("""
import json, sys
print(json.dumps([dict(date='2025-12-10', marketOpen='2025-12-10T09:00:00+09:00',
                      usSession='2025-12-09', usClose='2025-12-09T21:00:00Z')]
                 if '2025-12-10' in sys.argv else []))
""")

        def git(*args):
            return subprocess.check_output(["git", *args], cwd=cwd, env={"PATH": os.environ["PATH"]},
                                           text=True, timeout=10).strip()
        git("init", "-q", "-b", branch)
        git("add", ".")
        git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", branch)
        git("update-ref", "refs/remotes/origin/" + branch, "HEAD")
        result[role] = (cwd, dict(PRISM_MI_ROLE=role, PATH=str(tmp_path) + ":" + os.environ["PATH"],
                                  PRISM_MI_PROD_ROOT=str(prod), PRISM_MI_SHA=git("rev-parse", "HEAD"),
                                  PRISM_MI_PYTHON=sys.executable, FRED_API_KEY="dummy"))
    result["prod"][1]["PRISM_MI_ACTIVATE"] = result["prod"][1]["PRISM_MI_SHA"]
    return result


def command(lane, role, action="dashboard", **changes):
    cwd, env = lane
    return dict(args=[sys.executable, "-B", "deploy/local-mi.py", role, action],
                cwd=cwd, env=env | changes, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def test_branch_port_database_and_fixture(lanes):
    for role, port, other in (("stage", 8284, "prod"), ("prod", 8283, "stage")):
        lane = lanes[role]
        result = subprocess.run(**command(lane, role), timeout=10, check=True)
        assert json.loads(result.stdout.splitlines()[-1]) == ["127.0.0.1", port, 200, role]
        for args in [command(lane, other, PRISM_MI_ROLE=other), command(lane, role, PRISM_MI_ROLE=other), command(lane, role, PRISM_MI_SHA=lanes[other][1]["PRISM_MI_SHA"]),
                     command(lane, role, PRISM_LOCAL_PORT=str(8283 if role == "stage" else 8284)),
                     command(lane, role, "collect")]:
            assert subprocess.run(**args, timeout=5).returncode != 0
    for action in ("dashboard", "midnight"):
        assert subprocess.run(**command(lanes["prod"], "prod", action, PRISM_MI_ACTIVATE=""), timeout=5).returncode != 0
    stage = lanes["stage"]
    for override in [dict(PRISM_STORAGE_ROOT=stage[1]["PRISM_MI_PROD_ROOT"]),
                     dict(PRISM_LOCAL_PUBLIC_ORIGIN="https://example.invalid")]:
        assert subprocess.run(**command(stage, "stage", **override), timeout=5).returncode != 0
    assert "# fail 0" in subprocess.run(**command(stage, "stage", "fixture"), timeout=20, check=True).stdout
    subprocess.run(["git", "switch", "-q", "-c", "release"], cwd=stage[0], check=True)
    assert subprocess.run(**command(stage, "stage"), timeout=5).returncode != 0
    subprocess.run(["git", "switch", "-q", "main"], cwd=stage[0], check=True)
    path = stage[0].parent / "stage-data"
    path.rename(path.with_name("reserved"))
    path.symlink_to(stage[1]["PRISM_MI_PROD_ROOT"])
    assert subprocess.run(**command(stage, "stage"), timeout=5).returncode != 0


def test_collector_lock_survives_exec_and_releases(lanes):
    import selectors
    lane = lanes["prod"]
    args = command(lane, "prod", "collect", PRISM_MI_CUTOVER=lane[1]["PRISM_MI_SHA"])
    for _ in range(2):
        with subprocess.Popen(**args) as worker:
            try:
                with selectors.DefaultSelector() as ready:
                    ready.register(worker.stdout, selectors.EVENT_READ)
                    assert ready.select(5)
                    assert worker.stdout.readline().startswith("prod collect release ")
                    assert ready.select(5)
                    assert json.loads(worker.stdout.readline())["status"] == "holiday"
                assert subprocess.run(**args, timeout=5).returncode != 0
            finally:
                worker.terminate()
                worker.wait(timeout=5)


@pytest.mark.skipif(os.environ.get("PRISM_TEST_MI_LOOPBACK") != "1", reason="requires local loopback")
def test_real_loopback(lanes, tmp_path):
    # Never occupy the tunnel origin, even if the actual production service is down.
    (tmp_path / "listen.mjs").write_text("""
import {Server} from 'node:http';
const listen = Server.prototype.listen;
Server.prototype.listen = function(port, host) {
  if (host !== '127.0.0.1' || ![8283,8284].includes(port)) throw Error('bad binding');
  return listen.call(this, port === 8283 ? 0 : port, host, async () => {
    const actual = this.address().port;
    const url = 'http://' + host + ':' + actual + '/api/market-intelligence?ticker=010060&date=2025-12-10';
    const response = await fetch(url, {redirect:'error', signal:AbortSignal.timeout(2500)});
    console.log(JSON.stringify([port,actual,response.status,(await response.json()).report.provider]));
    this.close();
  });
};
""")
    for role, port in (("stage", 8284), ("prod", 8283)):
        result = subprocess.run(**command(lanes[role], role), timeout=10)
        assert result.returncode == 0, result.stderr
        requested, actual, status, provider = json.loads(result.stdout.splitlines()[-1])
        assert (requested, status, provider) == (port, 200, role)
        assert actual == 8284 if role == "stage" else actual not in (8283, 8284)
        print(role, actual, status)


def test_collector_entry_with_fixture_providers(lanes, tmp_path):
    listener = (tmp_path / "listen.mjs").read_text()
    lane = lanes["prod"]
    with sqlite3.connect(tmp_path / "existing/4_local_database/prism.sqlite") as db:
        db.execute("UPDATE prism_records SET record_key = ?, value_json = ?",
                   (json.dumps(['010060', '2025-12-09']), json.dumps(dict(report_date='2025-12-09'))))
    (tmp_path / "listen.mjs").write_text("""
const Clock = Date;
globalThis.Date = class extends Clock {
  static now() {return Clock.parse('2025-12-10T08:00:00+09:00')}
  constructor(...args) {super(...(args.length ? args : [globalThis.Date.now()]))}
};
let calls = 0;
globalThis.fetch = async url => {
  calls++;
  switch(new URL(url).hostname) {
    case 'api.stlouisfed.org': return Response.json({observations:[{date:'2025-12-09',value:'4.2'}]});
    case 'opendart.fss.or.kr': return Response.json({status:'013'});
    case 'api.perplexity.ai': return Response.json({id:'fixture',results:[
      {title:'OCI Holdings',url:'https://example.invalid/oci',date:'2025-12-09',snippet:'solar'}]});
    default: throw Error('unexpected fixture URL');
  }
};
const log = console.log;
console.log = line => {
  const event = JSON.parse(line);
  log(JSON.stringify({...event,calls}));
  process.exit(0);
};
""")
    args = command(lane, "prod", "collect", PRISM_MI_CUTOVER=lane[1]["PRISM_MI_SHA"],
                   DART_API_KEY="fixture", DART_CORP_CODE_010060="00000000", PERPLEXITY_API_KEY="fixture")
    for status, calls in (("published", 11), ("already_run", 0)):
        result = subprocess.run(**args, timeout=8, check=True)
        event = json.loads(result.stdout.splitlines()[-1])
        assert (event["status"], event["calls"]) == (status, calls)
    (tmp_path / "listen.mjs").write_text(listener)
    result = subprocess.run(**command(lane, "prod"), timeout=8, check=True)
    assert json.loads(result.stdout.splitlines()[-1]) == ["127.0.0.1", 8283, 200, "Perplexity Search API + OpenDART"]


def test_child_attests_own_revision_and_pid(lanes, tmp_path):
    cwd, env = lanes["prod"]
    probe = tmp_path / "identity.mjs"
    probe.write_text("""
import {Server} from 'node:http';
Server.prototype.listen = function(port, host) {
  const headers = {};
  this.emit('request', {method:'GET',headers:{host},url:'/api/market-intelligence?ticker=010060'},
    {setHeader(k,v){headers[k]=v},writeHead(status){this.status=status},end(){
      console.log(JSON.stringify([this.status,headers['x-prism-serving-sha'],headers['x-prism-process-id']]));
    }});
};
""")
    child_env = dict(PATH=os.environ["PATH"], PRISM_STORAGE_ROOT=env["PRISM_MI_PROD_ROOT"],
                     PRISM_LOCAL_ATTEST="1", PRISM_MI_SHA="0" * 40)
    with subprocess.Popen([shutil.which("node"), "--import", str(probe), "server/local-dashboard.mjs"],
                          cwd=cwd, env=child_env, text=True, stdout=subprocess.PIPE) as child:
        try:
            out, _ = child.communicate(timeout=7)
        finally:
            if child.poll() is None:
                child.kill()
        assert child.returncode == 0
        assert json.loads(out) == [200, env["PRISM_MI_SHA"], str(child.pid)]


@pytest.mark.parametrize("lanes", [True], indirect=True)
def test_archive_dashboard_handoff(lanes, tmp_path):
    # Stop at exec: no listener, midnight refresh, collection or remote access.
    (tmp_path / "node").write_text("""#!/bin/sh
test -z "$FRED_API_KEY" || exit 9
echo "$1 $PRISM_MI_PORT $PRISM_MI_LANE"
""")
    pair = dict(PRISM_MI_PORT="18785", PRISM_MI_LANE="archive")
    for role, action in (("stage", "dashboard"), ("prod", "dashboard"), ("prod", "midnight")):
        lane = lanes[role]
        collision = "8284" if role == "stage" else "8283"
        for invalid in (pair | dict(PRISM_MI_PORT=collision), dict(PRISM_MI_PORT="18785"), dict(PRISM_MI_LANE="archive"),
                        pair | dict(PRISM_MI_LANE="fixture"), pair | dict(PRISM_MI_LANE=""),
                        *(pair | dict(PRISM_MI_PORT=p) for p in ("", "0", "01", "65536", "1x", "１２", "12\n"))):
            result = subprocess.run(**command(lane, role, action, **invalid), timeout=5)
            assert result.returncode != 0 and not result.stdout
        result = subprocess.run(**command(lane, role, action, **pair), timeout=5, check=True)
        entry = "deploy/local-midnight.mjs" if action == "midnight" else "server/local-dashboard.mjs"
        assert result.stdout.splitlines()[-1] == entry + " 18785 archive"
