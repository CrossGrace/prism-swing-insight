"""Synthetic-only checks for the Swing release guard and wave adapter.

No broker, systemd, live state, credentials or deployment scripts are used.
"""
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import date, datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from types import ModuleType, SimpleNamespace

import pytest

from tools import swing_book_guard as books
from tools import swing_offline_guard as guard
from tools import swing_wave_adapter as adapter


def fails(code):
    return pytest.raises(guard.GuardError, match=code)


def moment(value):
    return datetime.fromisoformat(value + '+09:00')


def calendar(now):
    return '2026-12-24', dict(date=now.date().isoformat(), open='09:00', close='15:30'), None


@pytest.mark.parametrize('stamp,allowed', [
    ('2026-12-24T07:59:59', True), ('2026-12-24T08:00:00', False),
    ('2026-12-24T09:00:00', False), ('2026-12-24T15:30:00', False),
    ('2026-12-24T15:44:59', False), ('2026-12-24T15:45:00', True),
    ('2027-01-04T08:00:00', False), ('2027-01-04T15:45:00', True),
])
def test_release_window(stamp, allowed):
    if allowed:
        guard.deployment_time(moment(stamp), calendar)
    else:
        with fails('MARKET_OR_RELEASE_WINDOW'):
            guard.deployment_time(moment(stamp), calendar)


def test_special_close_and_calendar_failure():
    def special(now):
        return None, dict(date=now.date().isoformat(), open='10:00', close='16:30'), None
    with fails('MARKET_OR_RELEASE_WINDOW'):
        guard.deployment_time(moment('2027-01-04T16:44:59'), special)
    guard.deployment_time(moment('2027-01-04T16:45:00'), special)
    guard.deployment_time(moment('2027-01-03T12:00:00'), lambda now: (None, None, None))
    with fails('CLOCK'):
        guard.deployment_time(datetime(2027, 1, 4), calendar)
    def unavailable(now):
        raise ValueError('calendar')
    with pytest.raises(ValueError):
        guard.deployment_time(moment('2027-01-04T16:00:00'), unavailable)


def private_file(path, value):
    path.write_text(value)
    path.chmod(0o600)


@pytest.fixture
def state(tmp_path):
    root = tmp_path / 'live'
    root.mkdir(mode=0o700)
    private_file(root / 'standing.json', 'synthetic approval')
    day = root / '2026-12-24'
    day.mkdir(mode=0o700)
    private_file(day / 'events.jsonl', 'synthetic event')
    proof_dir = tmp_path / 'proof'
    proof_dir.mkdir(mode=0o700)
    return root, proof_dir / 'snapshot.json'


def test_snapshot_covers_names_bytes_and_new_dates(state):
    root, _ = state
    old = guard.snapshot(root)
    private_file(root / '2026-12-24' / 'events.jsonl', 'changed')
    assert guard.snapshot(root) != old
    private_file(root / '2026-12-24' / 'events.jsonl', 'synthetic event')
    assert guard.snapshot(root) == old
    (root / '2027-01-04').mkdir(mode=0o700)
    assert guard.snapshot(root) != old


def test_snapshot_rejects_symlinks_and_private_permission_loss(state, tmp_path):
    root, _ = state
    target = tmp_path / 'other'
    private_file(target, 'synthetic')
    (root / '2026-12-24' / 'link').symlink_to(target)
    with fails('UNSAFE_RECORD'):
        guard.snapshot(root)
    (root / '2026-12-24' / 'link').unlink()
    (root / 'standing.json').chmod(0o644)
    with fails('STANDING_PERMISSIONS'):
        guard.snapshot(root)


def test_begin_verify_and_changed_state(state, monkeypatch, tmp_path):
    root, proof = state
    old, new = 'a'*40, 'b'*40
    calls = []
    monkeypatch.setattr(guard, 'static_check', lambda *a: (object(), {'binding': 'synthetic'}))
    monkeypatch.setattr(guard, 'broker_check', lambda *a: calls.append('broker'))
    monkeypatch.setattr(guard, 'completed_services', lambda *a: calls.append('timers'))
    production = tmp_path / 'production'
    guard.run('check', root, old, new, proof, production)
    assert calls == []
    with fails('PROOF_READ'):
        guard.run('verify', root, old, new, proof, production)
    guard.run('begin', root, old, new, proof, production)
    assert calls == ['broker']
    assert proof.stat().st_mode & 0o077 == 0
    with fails('PROOF_EXISTS'):
        guard.run('begin', root, old, new, proof, production)
    guard.run('verify', root, old, new, proof, production)
    guard.run('end', root, old, new, proof, production)
    assert calls == ['broker', 'timers']
    with fails('PROOF_MISMATCH'):
        guard.run('verify', root, old, 'c'*40, proof, production)
    private_file(root / 'standing.json', 'changed')
    with fails('PROOF_MISMATCH'):
        guard.run('check', root, old, new, proof, production)


def test_begin_does_not_save_if_state_changes_during_broker_check(state, monkeypatch, tmp_path):
    root, proof = state
    monkeypatch.setattr(guard, 'static_check', lambda *a: (object(), {}))
    monkeypatch.setattr(guard, 'broker_check',
                        lambda *a: private_file(root / '2026-12-24' / 'events.jsonl', 'changed'))
    with fails('STATE_CHANGED'):
        guard.run('begin', root, 'a'*40, 'b'*40, proof, tmp_path / 'production')
    assert not proof.exists()


def test_proof_cannot_be_inside_live_state_or_repo(state, tmp_path):
    root, proof = state
    with fails('PROOF_LOCATION'):
        guard.proof_path(root / 'proof.json', root, tmp_path / 'repo')
    proof.parent.chmod(0o755)
    with fails('PROOF_PERMISSIONS'):
        guard.proof_path(proof, root, tmp_path / 'repo')


class FakeReader:
    ids = ('synthetic',)
    def __init__(self, holdings, orders=0):
        self.holdings = iter(holdings)
        self.orders = orders
    def holding(self):
        return next(self.holdings)
    def open_orders(self, day):
        return self.orders


def compare(holding, count, record, day):
    expected = record['position']['qty'] if record and record['position'] else 0
    return holding[0] == expected and count == 0, 'synthetic'


def test_account_requires_flat_and_matching_records():
    reader = FakeReader([(0, None), (0, None)])
    guard.observe_account(reader, lambda: 0, lambda: reader.ids, compare, None, [], '2027-01-04')
    reader = FakeReader([(1, 100), (1, 100)])
    with fails('HOLDING_PRESENT'):
        guard.observe_account(reader, lambda: 0, lambda: reader.ids, compare,
                              {'position': {'qty': 1}}, ['live'], '2027-01-04')
    reader = FakeReader([(1, 100), (1, 100)])
    with fails('POSITION_MISMATCH'):
        guard.observe_account(reader, lambda: 0, lambda: reader.ids, compare, None, [], '2027-01-04')


@pytest.mark.parametrize('case', ['pending', 'orders', 'holding', 'identity', 'exposure'])
def test_account_unknown_or_changed_is_blocked(case):
    reader = FakeReader([(0, None), (1, 100) if case == 'holding' else (0, None)],
                        orders=1 if case == 'orders' else 0)
    with fails('HOLDING_PRESENT' if case == 'exposure' else 'BROKER_CHANGED_OR_OPEN'):
        guard.observe_account(reader, lambda: 1 if case == 'pending' else 0,
                              lambda: ('other',) if case == 'identity' else reader.ids,
                              compare, None, ['live'] if case == 'exposure' else [], '2027-01-04')


def test_services_must_be_stopped_and_pinned(monkeypatch, tmp_path):
    def states(unit):
        if unit == 'prism-oci-live.timer':
            return dict(ActiveState='active', UnitFileState='enabled')
        if unit == 'prism-oci-practice.timer':
            return dict(ActiveState='inactive', UnitFileState='disabled')
        return dict(ActiveState='inactive', WorkingDirectory=str(tmp_path), ExecStart='x ' + 'b'*40)
    guard.stopped_services(states)
    monkeypatch.setattr(guard, 'git', lambda path, *a: 'b'*40 if a == ('rev-parse', 'HEAD') else '')
    guard.completed_services(tmp_path, 'b'*40, states)
    def bad(unit):
        row = states(unit)
        if unit == 'prism-oci-practice.timer':
            row['UnitFileState'] = 'enabled'
        return row
    with fails('PRACTICE_TIMER'):
        guard.completed_services(tmp_path, 'b'*40, bad)
    with fails('EXECUTOR_NOT_STOPPED'):
        guard.stopped_services(lambda unit: dict(ActiveState='active'))
    with fails('LIVE_VERSION_PIN'):
        guard.completed_services(tmp_path, 'c'*40, states)


def fake_git(path):
    path.mkdir(exist_ok=True)
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1')
    def run(*args):
        return subprocess.run(['git', '-C', str(path), *args], check=True, capture_output=True,
                              text=True, env=env).stdout.strip()
    run('init', '-q')
    return run


def commit(run, message):
    run('add', '.')
    run('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', message)
    return run('rev-parse', 'HEAD')


def test_revision_blocks_dirty_and_protected_changes(tmp_path):
    repo = tmp_path / 'repo'
    git = fake_git(repo)
    for name in guard.PROTECTED:
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('synthetic policy')
    old = commit(git, 'base')
    (repo / 'change.txt').write_text('safe change')
    new = commit(git, 'candidate')
    guard.revision(old, new, repo)
    (repo / 'change.txt').write_text('uncommitted')
    with fails('CANDIDATE_DIRTY'):
        guard.revision(old, new, repo)
    (repo / guard.PROTECTED[0]).write_text('changed policy')
    unsafe = commit(git, 'unsafe')
    with fails('PROTECTED_POLICY_CHANGED'):
        guard.revision(old, unsafe, repo)


@pytest.mark.parametrize('name,today,allowed', [
    ('morning/2026-12-22/plan.json', date(2026, 12, 22), True),
    ('inputs/2026-12-31.json', date(2027, 1, 4), True),
    ('sessions/2027-01-04/plan.json', date(2027, 1, 4), True),
    ('days/2028-02-29.json', date(2028, 3, 1), True),
    ('covers/2027-02-29/data.json', date(2027, 3, 1), False),
    ('inputs/2026-12-21.json', date(2027, 1, 4), False),
    ('inputs/2027-01-05.json', date(2027, 1, 4), False),
    ('inputs/2027-01-04/../bad', date(2027, 1, 4), False),
    ('x/inputs/2027-01-04.json', date(2027, 1, 4), False),
    ('inputs/2027-01-04.json.bak', date(2027, 1, 4), False),
])
def test_dated_additions(name, today, allowed):
    assert books.dated_addition(name, today) is allowed


def test_book_history_remains_immutable():
    base = {'r4.json': 'old', 'scheduled.json': 'old', 'days/2026-12-21/r4.json': 'old'}
    current = dict(base, **{'r4.json': 'new', 'scheduled.json': 'new',
                           'sessions/2027-01-04/plan.json': 'new'})
    assert books.check_tree(base, current, date(2027, 1, 4)) == (1, 2)
    current['days/2026-12-21/r4.json'] = 'changed'
    with fails('BOOKS_HISTORY_EDITED'):
        books.check_tree(base, current, date(2027, 1, 4))
    del current['days/2026-12-21/r4.json']
    with fails('BOOKS_REMOVED'):
        books.check_tree(base, current, date(2027, 1, 4))
    with fails('BOOKS_MISSING'):
        books.check_tree({}, {}, date(2027, 1, 4))


def test_migration_provider_detects_unexpected_state(tmp_path):
    root = tmp_path / 'state'
    ticker = 'sample'
    base = {'r4.json': 'old', 'days/2026-12-21/plan.json': 'old'}
    current = dict(base, **{'days/2027-01-04/plan.json': 'new'})
    hashes = {'other.json': 'original', 'prism-watchlist/sample/prices.json': 'updated'}
    class Provider:
        LIVE, WATCH, POLICIES, ExitStack = root, Path('prism-watchlist'), (ticker,), ExitStack
        @staticmethod
        def expected():
            return ({'other.json': 'original', 'prism-watchlist/sample/prices.json': 'original'}, {})
        @staticmethod
        def locks(stack, path, exclusive):
            assert path == root and exclusive is True
        @staticmethod
        def sha(path):
            return hashes[str(path.relative_to(root))]
        @staticmethod
        def tree(path):
            return current
        @staticmethod
        def entries(ticker, manifest):
            return base
    assert books.migration_check(Provider, date(2027, 1, 4)) == {ticker: current}
    hashes['other.json'] = 'bad'
    with fails('BOOKS_UNEXPECTED_STATE'):
        books.migration_check(Provider, date(2027, 1, 4))


def wave_fixture(tmp_path):
    repo = tmp_path / 'repo'
    git = fake_git(repo)
    (repo / 'tools').mkdir()
    for name in ('swing_offline_guard.py', 'swing_book_guard.py'):
        (repo / 'tools' / name).write_text('# synthetic\n')
    sha = commit(git, 'synthetic')
    migration = tmp_path / 'migration'
    migration.mkdir()
    (migration / 'publish.py').write_text('# synthetic\n')
    old = tmp_path / 'wave6'
    old.mkdir()
    (old / 'env.sh').write_text('# original\n')
    wave = tmp_path / 'wave7'
    wave.mkdir()
    files = {
        'env.sh': 'export R="$first/wave7"\n',
        'activate.sh': 'source "$first/wave7/env.sh"\ntest ! -e "$R/promoted"\n'
                       '"$runner" -B tools/swing_release_gate.py "$sha" --promote\n',
        'switch.sh': 'source "$first/wave7/env.sh"\noffline_live\n'
                     'for t in x prism-oci-practice y; do :; done\n'
                     'echo "$sha" > "$R/activated"\n',
        'local-post.sh': 'source "$first/wave7/env.sh"\necho "$sha" > "$R/local-post-ok"\n',
        'books-check.py': '# synthetic original\n',
    }
    for name, contents in files.items():
        (wave / name).write_text(contents)
    return repo, migration, old, wave, sha


def test_wave_adapter_injects_barriers_without_touching_prior_wave(tmp_path):
    repo, migration, old, wave, sha = wave_fixture(tmp_path)
    adapter.integrate(wave, 6, repo, migration)
    assert (old / 'env.sh').read_text() == '# original\n'
    activate = (wave / 'activate.sh').read_text()
    assert activate.index('offline_begin') < activate.index('--promote')
    assert 'offline_verify\noffline_live' in (wave / 'switch.sh').read_text()
    assert (wave / 'local-post.sh').read_text().index('offline_end') < \
        (wave / 'local-post.sh').read_text().index('local-post-ok')
    compile((wave / 'books-check.py').read_text(), '<synthetic>', 'exec')
    if shutil.which('bash'):
        for name in ('env.sh', 'activate.sh', 'switch.sh', 'local-post.sh'):
            subprocess.run(['bash', '-n', str(wave / name)], check=True)
        runner = tmp_path / 'runner'
        runner.write_text('#!/bin/sh\nprintf "%s\\n" "$@" >> "$CALLS"\n')
        runner.chmod(0o700)
        log = tmp_path / 'calls'
        env = dict(os.environ, first=str(tmp_path), runner=str(runner), st=str(tmp_path / 'state'),
                   proof=str(tmp_path / 'proof'), old='a'*40, sha=sha, prod=str(tmp_path / 'prod'),
                   CALLS=str(log))
        subprocess.run(['bash', '-c', 'source "$1"; offline_begin; offline_verify; offline_end; migrate verify',
                        '_', str(wave / 'env.sh')], env=env, check=True)
        args = log.read_text().splitlines()
        assert 'begin' in args and 'verify' in args and 'end' in args
        assert '--new' in args and sha in args and str(wave / 'books-check.py') in args
    with fails('WAVE_ALREADY_INTEGRATED'):
        adapter.integrate(wave, 6, repo, migration)


def test_wave_adapter_refuses_used_or_unexpected_wave(tmp_path):
    repo, migration, old, wave, _ = wave_fixture(tmp_path)
    original = (wave / 'activate.sh').read_text()
    (wave / 'configured').touch()
    with fails('WAVE_ALREADY_USED'):
        adapter.integrate(wave, 6, repo, migration)
    (wave / 'configured').unlink()
    (wave / 'activate.sh').write_text('source "$first/wave7/env.sh"\nunknown layout\n')
    with fails('WAVE_PROMOTION'):
        adapter.integrate(wave, 6, repo, migration)
    assert (wave / 'env.sh').read_text() == 'export R="$first/wave7"\n'
    (wave / 'activate.sh').write_text(original)
    with fails('WAVE_NUMBER'):
        adapter.integrate(wave, 5, repo, migration)
    (wave / 'books-check.py').unlink()
    (wave / 'books-check.py').symlink_to(old / 'env.sh')
    with fails('WAVE_FILE'):
        adapter.integrate(wave, 6, repo, migration)


def install_module(monkeypatch, name, **attributes):
    import tools
    module = ModuleType('tools.' + name)
    for key, value in attributes.items():
        setattr(module, key, value)
    monkeypatch.setitem(sys.modules, 'tools.' + name, module)
    monkeypatch.setattr(tools, name, module, raising=False)
    return module


def test_standing_options_are_revalidated_without_real_state(monkeypatch, tmp_path):
    @dataclass
    class Config:
        root: Path = Path('.')
        no_buy_dates: tuple = ('2026-12-25',)
        emergency_stop_pct: float | None = None
    record = dict(rules=dict(noBuyDates=['2026-12-25', '2027-01-04'], emergency=8))
    calls = []
    def private(path):
        assert path == tmp_path / 'standing.json'
    def standing(cfg, now):
        calls.append(cfg)
        return dict(binding='a'*64)
    install_module(monkeypatch, 'swing_health', calendar_info=lambda now: (None, None, None))
    install_module(monkeypatch, 'swing_live_policy', Config=Config)
    install_module(monkeypatch, 'swing_live_approval', private=private, standing=standing)
    install_module(monkeypatch, 'swing_live_ledger', control=lambda path: record)
    monkeypatch.setattr(guard, 'revision', lambda *a: None)
    monkeypatch.setattr(guard, 'stopped_services', lambda: None)
    cfg, _ = guard.static_check(tmp_path, 'a'*40, 'b'*40, moment('2027-01-04T16:00:00'))
    assert cfg.no_buy_dates == ('2026-12-25', '2027-01-04') and cfg.emergency_stop_pct == 8
    assert calls == [cfg]
    record['rules']['noBuyDates'] = []
    with fails('STANDING_DATES'):
        guard.static_check(tmp_path, 'a'*40, 'b'*40, moment('2027-01-04T16:00:00'))
    record['rules']['noBuyDates'] = ['2026-12-25']
    record['rules']['emergency'] = True
    with fails('STANDING_STOP'):
        guard.static_check(tmp_path, 'a'*40, 'b'*40, moment('2027-01-04T16:00:00'))


def test_broker_adapter_uses_bound_read_only_inquiries(monkeypatch, tmp_path):
    calls = []
    class Reader:
        ids = {'CANO': 'synthetic', 'ACNT_PRDT_CD': '00'}
        client = object()
        def __init__(self):
            calls.append('reader')
        def ask(self, function, *args):
            return function(*args)
        def holding(self):
            calls.append('holding')
            return 0, None
        def open_orders(self, day):
            calls.append('orders')
            return 0
    def kis(client, api, tr, params):
        assert api == 'trading/inquire-psbl-rvsecncl' and tr == 'TTTC0084R'
        assert params['CANO'] == 'synthetic' and params['INQR_DVSN_1'] == '1'
        calls.append('pending')
        return dict(output=[])
    install_module(monkeypatch, 'swing_health', kis=kis, number=int, inquiry_ids=lambda: Reader.ids)
    install_module(monkeypatch, 'swing_live_executor', binding=lambda root, reader: 'a'*64)
    install_module(monkeypatch, 'swing_live_ledger', exposed=lambda *a: [])
    install_module(monkeypatch, 'swing_preflight', KisReader=Reader, last_live=lambda *a: None,
                   reconcile=compare)
    cfg = SimpleNamespace(root=tmp_path)
    guard.broker_check(cfg, dict(binding='a'*64), moment('2027-01-04T16:00:00'))
    assert calls == ['reader', 'pending', 'holding', 'orders', 'pending', 'holding']
    with fails('ACCOUNT_BINDING'):
        guard.broker_check(cfg, dict(binding='b'*64), moment('2027-01-04T16:00:00'))


def generated_source(tmp_path):
    root = tmp_path / 'waves'
    root.mkdir(mode=0o700)
    base = root / 'wave6'
    base.mkdir(mode=0o700)
    sha = 'a'*40
    (base / 'final.sha').write_text(sha)
    (base / 'local-post-ok').write_text(sha)
    pin = 'z'*20 + '-ops-'
    files = {
        'env.sh': 'source "$HOME/wave5/env.sh"\n'
                  'export R="$first/wave6" ops="$first/wave6" proof="$first/wave6/proof"\n',
        'prepare.sh': 'source "$HOME/wave5/env.sh"\nw="$first/wave6"\n'
                      'for u in "${units[@]}"; do :; done\n'
                      'file="$sys/${pins}' + 'z'*16 + '-ops-$v.conf"\n'
                      'test "$ops/candidate" = "$ops/candidate"\n'
                      'echo wave 6 service snapshot saved paths.tsv\n',
        'activate.sh': 'source "$HOME/wave6/env.sh"\ntest ! -e "$R/promoted"\n'
                       '"$runner" -B tools/swing_release_gate.py "$sha" --promote\n',
        'switch.sh': 'source "$HOME/wave6/env.sh"\noffline_live\n'
                     'for t in x prism-oci-practice y; do :; done\n'
                     'echo "$sha" > "$R/activated"\n'
                     '# WorkingDirectory "$prod" "$sha" ' + pin + '\n',
        'local-post.sh': 'source "$HOME/wave6/env.sh"\n'
                         'echo "$sha" > "$R/local-post-ok"\n',
        'render.py': '# old,sha,prod old[:8] sha[:8] WorkingDirectory={prod}\n',
        'check-config.py': '# synthetic\n',
        'books-check.py': '# synthetic\n',
        'ui.py': '# synthetic\n',
        'ui-books.py': '# synthetic\n',
        'books-verify.mjs': '// synthetic\n',
        'configure.sh': 'source "$HOME/wave6/env.sh"\n'
                        '# tools.swing_services.units "$sha"\n',
        'precheck.sh': 'source "$HOME/wave6/env.sh"\n'
                       '# paths.tsv WorkingDirectory\n'
                       'offline_live\n',
    }
    for name in ('stage.sh', 'gate.sh', 'run-step.sh', 'run-ui.sh'):
        files[name] = 'source "$HOME/wave6/env.sh"\n'
    for name, content in files.items():
        (base / name).write_text(content)
    return root, base, pin


def test_generator_creates_only_new_wave_and_pins_versions(tmp_path):
    fixture = tmp_path / 'fixture'
    fixture.mkdir()
    repo, migration, _, _, _ = wave_fixture(fixture)
    root, base, pin = generated_source(tmp_path)
    before = {p.name: p.read_bytes() for p in base.iterdir()}
    wave = adapter.generate(root, 6, repo, migration)
    assert wave == root / 'wave7'
    assert before == {p.name: p.read_bytes() for p in base.iterdir()}
    assert not (wave / 'live-off.sh').exists() and not (wave / 'live-on.sh').exists()
    assert pin in (wave / 'prepare.sh').read_text()
    switch = (wave / 'switch.sh').read_text()
    assert 'zzzz' + pin in switch and 'prism-oci-live' in switch and 'prism-oci-practice' not in switch
    assert switch.index('offline_verify') < switch.index('offline_live')
    assert switch.index('offline_end') < switch.index('activated')
    assert 'wave6/env.sh' in (wave / 'env.sh').read_text()
    assert 'R="$first/wave7"' in (wave / 'env.sh').read_text()
    go = (wave / 'go.sh').read_text()
    assert go.index('gate') < go.index('activate') < go.index('local-post')
    assert 'sleep' not in go and '--promote' not in go
    if shutil.which('bash'):
        for shell in wave.glob('*.sh'):
            subprocess.run(['bash', '-n', str(shell)], check=True)
    with fails('WAVE_EXISTS'):
        adapter.generate(root, 6, repo, migration)


def test_generator_rejects_unverified_base_and_drift(tmp_path):
    fixture = tmp_path / 'fixture'
    fixture.mkdir()
    repo, migration, _, _, _ = wave_fixture(fixture)
    root, base, _ = generated_source(tmp_path)
    (base / 'local-post-ok').write_text('b'*40)
    with fails('BASE_NOT_VERIFIED'):
        adapter.generate(root, 6, repo, migration)
    (base / 'local-post-ok').write_text('a'*40)
    (base / 'render.py').write_text('# changed layout\n')
    with fails('RENDER_VERSION'):
        adapter.generate(root, 6, repo, migration)
    assert not (root / 'wave7').exists()

def test_generated_books_provider_is_pinned(tmp_path):
    fixture = tmp_path / 'fixture'
    fixture.mkdir()
    repo, migration, _, _, _ = wave_fixture(fixture)
    root, _, _ = generated_source(tmp_path)
    wave = adapter.generate(root, 6, repo, migration)
    (migration / 'publish.py').write_text('# changed synthetic provider\n')
    result = subprocess.run([sys.executable, '-B', str(wave / 'books-check.py')],
                            capture_output=True, text=True)
    assert result.returncode != 0 and 'PROVIDER_CHANGED' in result.stderr
