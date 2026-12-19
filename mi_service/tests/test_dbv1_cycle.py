"""Offline evaluator regressions."""
from xml.etree.ElementTree import fromstring

import pytest

from tools import dbv1_cycle as cycle


@pytest.mark.parametrize('xml,optional,expected', [
    ('<properties/><system-out>ok</system-out>', False, 'PASS'),
    ('<failure/>', False, 'FAIL'),
    ('<error/>', True, 'FAIL'),
    ('<skipped/>', False, 'UNVERIFIED'),
    ('<skipped/>', True, 'OPTIONAL_SKIP'),
    (None, False, 'UNVERIFIED'),
])
def test_case_status(xml, optional, expected):
    case = fromstring(f'<testcase>{xml}</testcase>') if xml else None
    assert cycle.case_status(case, optional) == expected


def test_mapping_and_injected_failure():
    path = 'mi_service/tests/test_dbv1_luna.py::test_numeric_contract'
    missing = 'mi_service/tests/test_dbv1_get.py::test_missing'
    bad = fromstring('<testcase classname="mi_service.tests.test_dbv1_luna" name="test_numeric_contract">'
                     '<failure message="expected 0 got 9"/></testcase>')
    results, unknown = cycle.evaluate([path, missing], [bad])
    assert not unknown and results['DB-04']['status']=='FAIL'
    assert results['DB-04']['observed'][path]['observed']=='expected 0 got 9'
    assert results['DB-07']['observed'][missing]['status']=='UNVERIFIED'
    assert results['DB-08']['status']==results['DB-09']['status']=='UNVERIFIED'
    assert cycle.exit_code(results)==1
    assert cycle.exit_code({'x':results['DB-07']})==2
    assert cycle.exit_code({'x':dict(status='PASS')})==0


def test_absent_or_self_attested_actor_is_unverified(tmp_path):
    from tools.dbv1_evidence import assess
    (tmp_path/'DB-08.json').write_text('{"execution":"simulation","status":"PASS"}')
    checkpoint, results = assess(tmp_path,'build','fixture')
    assert checkpoint is None and cycle.exit_code(results)==2
    assert [v['status'] for v in results.values()]==['UNVERIFIED','UNVERIFIED']
    assert 'test_dbv1_tcp' in cycle.missing_contracts([])


def test_optional_skip_and_required_skip():
    case = fromstring('<testcase classname="mi_service.tests.test_dbv1_pattern" '
                      'name="test_stumpy_reference"><skipped/></testcase>')
    normal = fromstring('<testcase classname="mi_service.tests.test_dbv1_pattern" '
                        'name="test_search_and_cutoff"><system-out>ok</system-out></testcase>')
    results, _ = cycle.evaluate([], [case,normal])
    assert results['DB-06']['status']=='PASS'
    assert results['DB-06']['observed'][cycle.OPTIONAL]['status']=='OPTIONAL_SKIP'
    case.set('name','test_no_overlap_with_current_query')
    assert cycle.evaluate([], [case,normal])[0]['DB-06']['status']=='UNVERIFIED'
