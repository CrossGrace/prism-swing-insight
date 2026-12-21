"""Offline regression and separate, evidence-based integration evaluation."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[1]
TESTS = ROOT/'mi_service/tests'
FIXTURES = [ROOT/'tools/dbv1_dryrun.json', TESTS/'test_dbv1.py', TESTS/'test_dbv1_recovery.py']
# Files may cover more than one contract. Local simulations never attest actors.
SUITES = {
    1: ('diagnose',),
    2: ('publication','incremental','replay','receipt','recovery'),
    3: ('incremental','replay','receipt','legacy_fred','publication','diagnose'),
    4: ('luna','excerpt','publisher','bls','g17','gpo','oci_notice','ppi','events'),
    5: ('intervals','market'),
    6: ('intervals','pattern','market'),
    7: ('get','tcp','market'),
    10: ('cycle',),
}
CORE = {
    2: 'DB01 DB02_W03 DB03_DB06 DB04 DB05 DB15_W04 DB02_restart_and_no_uncertain_dispatch '
       'DB02_W04_after_response_before_page_commit load_idempotent provenance_and_rehearsal',
    3: 'DB03_DB06 DB07_DB13_DB16 DB10_DB14_E06 DB11_E01_E02 E03_E04 E05_W06 '
       'future_publication_does_not_enter_backfill official_shapes_and_historical_proofs '
       'DB13_50_future DB10_E03_repeat_correction DB07_staged_bar_cannot_enter_precommit_replay',
    4: 'DB08 DB09_DB12_W05 DB10_E03_repeat_correction reprocess_version',
    5: 'DB07_DB13_DB16 DB13_50_future DB18_R03_R04 DB07_staged_bar_cannot_enter_precommit_replay',
    7: 'R05_R06_R07 DB18_R03_R04 W01_R01_frozen_checkpoint read_isolation '
       'markdown_retrospective_sections markdown_reconstructed_fred',
}
OPTIONAL = 'mi_service/tests/test_dbv1_pattern.py::test_stumpy_reference'


def contracts(node):
    path, name = node.split('::',1)
    stem = Path(path).stem
    if stem == 'test_dbv1':
        return [i for i, names in CORE.items() if name.split('[')[0][5:] in names.split()]
    return [i for i, files in SUITES.items() if stem.removeprefix('test_dbv1_') in files]


def case_status(case, optional=False):
    if case is None:
        return 'UNVERIFIED'
    if any(case.find(tag) is not None for tag in ('failure', 'error')):
        return 'FAIL'
    if case.find('skipped') is not None:
        return 'OPTIONAL_SKIP' if optional else 'UNVERIFIED'
    return 'PASS'


def summarize(states):
    return ('FAIL' if 'FAIL' in states else
            'UNVERIFIED' if 'UNVERIFIED' in states or 'PASS' not in states else 'PASS')


def evaluate(nodes, cases):
    found = {}
    for case in cases:
        node = case.get('classname','').replace('.','/')+'.py::'+case.get('name','')
        state = case_status(case, node==OPTIONAL)
        if node not in found or state=='FAIL':
            error = next((c for c in case if c.tag in ('failure','error','skipped')), None)
            found[node] = dict(status=state, observed=error.get('message') if error is not None else state)
    rows = {f'DB-{i:02}':{} for i in range(1,11)}
    unmapped = []
    for node in sorted(set(nodes) | found.keys()):
        groups = contracts(node)
        if not groups:
            unmapped.append(node)
        for i in groups:
            rows[f'DB-{i:02}'][node] = found.get(node, dict(status='UNVERIFIED',observed='missing'))
    results = {key:dict(expected='PASS', status=summarize([c['status'] for c in data.values()]),
                        observed=data, evidence='cases.xml') for key,data in rows.items()}
    return results, unmapped


def missing_contracts(nodes):
    # Distinguish a missing mandatory module or legacy case from a clean JUnit subset.
    modules = {Path(n.split('::')[0]).stem for n in nodes}
    functions = {n.split('[')[0] for n in nodes}
    missing = {f'test_dbv1_{m}' for group in SUITES.values() for m in group} - modules
    missing.update({f'mi_service/tests/test_dbv1.py::test_{name}'
                    for names in CORE.values() for name in names.split()} - functions)
    return sorted(missing)


def fingerprint(files):
    return hashlib.sha256(json.dumps({str(p.relative_to(ROOT)):hashlib.sha256(p.read_bytes()).hexdigest()
                                      for p in sorted(files)},sort_keys=True).encode()).hexdigest()


def exit_code(results, incomplete=False):
    states = [row['status'] for row in results.values()]
    return 1 if 'FAIL' in states else 2 if incomplete or 'UNVERIFIED' in states else 0


def run(folder, evidence=None):
    tests = sorted(TESTS.glob('test_dbv1*.py'))
    files = [*tests, *ROOT.glob('mi_service/*.py'), *ROOT.glob('mi_service/dbv1/*.py'),
             ROOT/'mi_service/dbv1/schema.sql', Path(__file__).resolve(), ROOT/'tools/dbv1_get.py',
             ROOT/'tools/dbv1_evidence.py', TESTS/'png_check.py', *FIXTURES,
             ROOT/'tools/dbv1_quality.py', TESTS/'test_quality_statistics.py', ROOT/'tests/test_ci_workflow_policy.py']
    build = fingerprint(files)
    report = dict(sha=subprocess.check_output(['git','rev-parse','HEAD'],cwd=ROOT,text=True).strip(),
                  build=build, fixture=fingerprint(FIXTURES), started=datetime.now(timezone.utc).isoformat(),
                  stage='integration' if evidence else 'self', checkpoint=None)
    with tempfile.TemporaryDirectory(prefix='prism-db1-') as tmp:
        env = dict(PATH=os.defpath,PYTEST_DISABLE_PLUGIN_AUTOLOAD='1',PRISM_DISABLE_SIGNAL_PUBLISH='1',
                   PYTHONPATH=os.getenv('PYTHONPATH',''),HOME=tmp,TMPDIR=tmp)
        cmd = [sys.executable,'-B','-m','pytest','--confcutdir=mi_service','-p','no:cacheprovider',
               '-q',*[str(p.relative_to(ROOT)) for p in tests]]
        xml = folder/'cases.xml'
        cases, nodes, rc = [], [], None
        try:
            listing = subprocess.run(cmd+['--collect-only'], cwd=ROOT,env=env,timeout=60,
                                     stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
            (folder/'collection.log').write_text(listing.stdout)
            nodes = [n for n in listing.stdout.splitlines() if n.startswith('mi_service/tests/') and '::' in n]
            if listing.returncode==0 and nodes:
                with (folder/'pytest.log').open('w') as log:
                    rc = subprocess.run(cmd+['-rs','-o','junit_logging=system-out','--junitxml='+str(xml)],cwd=ROOT,env=env,
                                        stdout=log,stderr=subprocess.STDOUT,timeout=240).returncode
                cases = list(ElementTree.parse(xml).iter('testcase'))
        except (subprocess.TimeoutExpired, OSError, ElementTree.ParseError) as exc:
            report['execution_error'] = type(exc).__name__
    results, unmapped = evaluate(nodes,cases)
    absent = missing_contracts(nodes)
    if absent or unmapped:
        row = results['DB-10']
        row.update(status=summarize([row['status'],'UNVERIFIED']),missing=absent)
    for case in cases:
        if case.get('name')=='test_checkpoint_requests_without_socket' and case_status(case)=='PASS':
            for line in case.findtext('system-out','').splitlines():
                if line.startswith('LOCAL_CHECKPOINT '):
                    report['local_simulation'] = json.loads(line.partition(' ')[2])
    required = {k:v for k,v in results.items() if k not in ('DB-08','DB-09')}
    for key in ('DB-08','DB-09'):
        results[key].update(evidence=None,observed='No independent record')
    if evidence:
        if __package__:
            from .dbv1_evidence import assess
        else:
            from dbv1_evidence import assess
        report['checkpoint'], actors = assess(evidence, build, report['fixture'])
        results.update(actors)
        required = results
    report['build_unchanged'] = fingerprint(files)==build
    incomplete = bool(unmapped or absent or rc!=0 or not report['build_unchanged'])
    code = exit_code(required,incomplete)
    if rc==1:
        code = 1
    report.update(results=results,unmapped=unmapped,pytest_exit=rc,exit=code,collected=len(nodes))
    (folder/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
    print(folder/'report.json', {k:v['status'] for k,v in results.items()})
    return code


if __name__=='__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('run_id')
    parser.add_argument('--integration',type=Path)
    args = parser.parse_args()
    if not re.fullmatch('[a-zA-Z0-9_-]{1,64}',args.run_id):
        raise SystemExit(2)
    root = ROOT/'.local/artifacts/db-refactor'/args.run_id
    root.mkdir(mode=0o700,parents=True,exist_ok=False)
    raise SystemExit(run(root,args.integration))
