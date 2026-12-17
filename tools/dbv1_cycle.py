"""Bounded local regression stages. Simulation is never Agent attestation."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[1]
TEST = 'mi_service/tests/test_dbv1.py'
GROUPS = {'self':('DB',18),'db-agent':('W',6),'decision-agent-http':('R',8),'replay':('E',6)}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(folder):
    paths = [ROOT/TEST,*sorted((ROOT/'mi_service/dbv1').glob('*.py')),ROOT/'mi_service/dbv1/schema.sql']
    build = subprocess.check_output(['git','rev-parse','HEAD'],cwd=ROOT,text=True).strip()
    manifest = dict(sha=build,files={str(p.relative_to(ROOT)):sha(p) for p in paths},
                    fixture=sha(ROOT/TEST),clock='2026-12-17T08:30:00+09:00')
    (folder/'manifest.json').write_text(json.dumps(manifest,indent=2))
    with tempfile.TemporaryDirectory(prefix='prism-db1-') as tmp:
        env = dict(PATH=os.defpath,PYTEST_DISABLE_PLUGIN_AUTOLOAD='1',PRISM_DISABLE_SIGNAL_PUBLISH='1',
                   PYTHONPATH=os.getenv('PYTHONPATH',''),HOME=tmp,TMPDIR=tmp)
        start = time.monotonic()
        cmd = [sys.executable,'-B','-m','pytest','--confcutdir=mi_service','-p','no:cacheprovider',
               '-q',TEST,'--junitxml='+tmp+'/cases.xml']
        result = subprocess.run(cmd,cwd=ROOT,env=env,timeout=60)
        elapsed = round(time.monotonic()-start,3)
        cases = list(ElementTree.parse(tmp+'/cases.xml').iter('testcase'))
    lines = ['# DB1 · '+build,'','Fixture HTTP handler only. Independent actors BLOCKED.','']
    failed = bool(result.returncode)
    for label,(prefix,n) in GROUPS.items():
        group = {}
        for i in range(1,n+1):
            key = f'{prefix}{i:02}'
            tests = [c for c in cases if key in c.get('name').split('[')[0].split('_')]
            state = 'NOT_RUN' if not tests else 'FAIL' if any(len(c)>0 for c in tests) else 'PASS'
            failed |= state!='PASS'
            group[key] = dict(handler=state,cases=[c.get('name') for c in tests])
            lines.append(f'- {key} {state} · {label}.json')
        (folder/(label+'.json')).write_text(json.dumps(dict(
            scope='offline regression',elapsed=elapsed,independent_agent='BLOCKED',ids=group),indent=2))
    quality = {mode:dict(status='BLOCKED',sessions=0,claims=0,required=0,numbers=0)
               for mode in ['historical','daily_detailed']}
    (folder/'quality.json').write_text(json.dumps(quality,indent=2))
    (folder/'evaluation.md').write_text('\n'.join(lines)+'\n')
    return 1 if failed else 2


if __name__=='__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('run_id')
    args = parser.parse_args()
    if not re.fullmatch('[a-zA-Z0-9_-]{1,64}',args.run_id):
        raise SystemExit(2)
    root = ROOT/'.local/artifacts/db-refactor'/args.run_id
    root.mkdir(mode=0o700,parents=True,exist_ok=False)
    raise SystemExit(run(root))
