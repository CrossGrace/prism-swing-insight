"""Offline invariants for the CI trigger and retained safety coverage."""

from pathlib import Path
import shlex

import yaml


ROOT = Path(__file__).resolve().parents[1]
CI_PATH = ROOT / ".github" / "workflows" / "ci.yml"


def _steps_text(job):
    return "\n".join(
        f"{step.get('name', '')}\n{step.get('run', '')}" for step in job["steps"]
    )


def test_ci_uses_one_default_on_prs_and_full_matrix_for_main_release_and_manual():
    workflow = yaml.load(CI_PATH.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)
    events = workflow["on"]

    assert events["push"]["branches"] == ["main", "release"]
    assert "pull_request" in events
    assert "workflow_dispatch" in events

    matrix = workflow["jobs"]["test"]["strategy"]["matrix"]["python-version"]
    expected_matrix = (
        "${{ fromJSON(github.event_name == 'pull_request' && "
        "'[\"3.11\"]' || '[\"3.10\",\"3.11\",\"3.12\"]') }}"
    )
    assert matrix == expected_matrix


def test_ci_keeps_license_browser_and_dashboard_gates():
    workflow = yaml.load(CI_PATH.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)
    jobs = workflow["jobs"]
    assert {"license-compliance", "dashboard", "test"}.issubset(jobs)

    license_job = _steps_text(jobs["license-compliance"])
    for retained in (
        "python tools/license_compliance.py",
        "tests/test_kr_full_batch_integration.py",
        "tests/test_us_full_batch_integration.py",
        "prism_inverse/tests",
        "stance/tests/",
        "cores/llm/tests/",
    ):
        assert retained in license_job

    dashboard_job = _steps_text(jobs["dashboard"])
    for retained in (
        "Verify browser minute policy replay",
        "Verify PointA replay in mobile and desktop Chromium",
        "npm run build",
    ):
        assert retained in dashboard_job


def test_report_data_and_offline_production_artifact_checks_remain():
    report_data = yaml.load(
        (ROOT / ".github" / "workflows" / "report-data.yml").read_text(encoding="utf-8"),
        Loader=yaml.BaseLoader,
    )
    report_job = _steps_text(report_data["jobs"]["report-data"])
    assert "tests/test_report_failure_privacy.py" in report_job
    assert "tests/test_report_pdf_pairing.py" in report_job

    predeploy = yaml.load(
        (ROOT / ".github" / "workflows" / "swing-predeploy.yml").read_text(encoding="utf-8"),
        Loader=yaml.BaseLoader,
    )
    predeploy_job = _steps_text(predeploy["jobs"]["predeploy"])
    for retained in (
        "Build Swing static artifact (no deployment secrets)",
        "PointA replay with synthetic APIs",
        "Offline preview safety and navigation",
        "BUILD_COMMIT.txt",
    ):
        assert retained in predeploy_job


def test_concurrency_groups_cancel_only_the_same_pr_or_push_ref():
    workflow = yaml.load(CI_PATH.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)
    concurrency = workflow["concurrency"]

    assert concurrency["cancel-in-progress"] == "true"
    assert concurrency["group"] == (
        "${{ github.workflow }}-${{ github.event.pull_request.number && format('pr-{0}', "
        "github.event.pull_request.number) || github.event_name == 'push' && "
        "format('push-{0}', github.ref) || format('{0}-{1}', github.event_name, "
        "github.run_id) }}"
    )


def full_db_step(step):
    if 'if' in step or 'continue-on-error' in step:
        return False
    args = shlex.split(step.get('run',''))
    if args[:3]!=['python','-m','pytest'] or '--confcutdir=mi_service' not in args:
        return False
    paths = [arg.rstrip('/') for arg in args[3:] if not arg.startswith('-')]
    return paths==['mi_service/tests'] and not any(
        arg.startswith(('--ignore','--deselect','--collect-only','--lf','--last-failed','-k','-m'))
        for arg in args[3:])


def test_db_step_selection():
    cmd = 'python -m pytest --durations=3 --confcutdir=mi_service mi_service/tests -q'
    assert full_db_step(dict(run=cmd))
    assert not full_db_step(dict(run=cmd.replace('tests ','tests/test_dbv1.py ')))
    assert not full_db_step(dict(run=cmd+' --ignore=mi_service/tests/test_dbv1_tcp.py'))
    assert not full_db_step({'run':cmd,'if':'false'})


def test_independent_db_contract_runs_without_skipping_legacy_or_tcp():
    workflow = yaml.load(CI_PATH.read_text(encoding='utf-8'), Loader=yaml.BaseLoader)
    db = workflow['jobs']['db-contract']
    assert 'if' not in db
    assert db['env']['PYTEST_DISABLE_PLUGIN_AUTOLOAD']=='1'
    assert any(full_db_step(step) for step in db['steps'])
    runtime = _steps_text(workflow['jobs']['license-compliance'])
    assert 'tests/test_dart_*.py' in runtime
    assert runtime.count('tests/test_report_calculations.py')==1
    assert runtime.count('tests/test_kr_report_calculation_prefetch.py')==1
