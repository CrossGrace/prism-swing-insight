"""Synthetic-only checks for the Swing release guard and wave adapter.

No broker, systemd, live state, credentials or deployment scripts are used.
"""
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import date, datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from types import ModuleType, SimpleNamespace

import pytest

from tests.test_swing_live_many import OCI, SL, below, two, world  # noqa: F401
from tools import swing_book_guard as books
from tools import swing_offline_guard as guard
from tools import swing_wave_adapter as adapter


@pytest.fixture(autouse=True)
def synthetic_guard_source(monkeypatch, tmp_path):
    source = """# Synthetic fixed guard
assert prop('prism-oci-live.service','ActiveState')=='inactive'
assert prop('prism-oci-live.timer','UnitFileState')=='disabled'
assert prop('prism-oci-live.timer','ActiveState')=='inactive'
assert prop('prism-oci-practice.timer','UnitFileState')=='enabled'
for short in ['feed','practice','live']:
    if short=='live':
        file_check()
    else: loaded_check()
print('live disabled')
"""
    (tmp_path / 'guard-ops-source.py').write_text(source)
    monkeypatch.setattr(adapter, 'GUARD_OPS_SHA256', hashlib.sha256(source.encode()).hexdigest())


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
    monkeypatch.setattr(guard, 'timer_services', lambda: None)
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
    monkeypatch.setattr(guard, 'timer_services', lambda: None)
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


def observe(held, record=None, carried=None):
    reader = FakeReader([held, held])
    guard.observe_account(reader, lambda: 0, lambda: reader.ids, compare, record, carried, '2027-01-04')


def test_account_is_flat_or_holds_exactly_the_recorded_position():
    observe((0, None))
    record = {'position': {'qty': 3}}
    observe((3, 100), record, {'qty': 3})
    for held, saved, carried, code in (
            ((1, 100), None, None, 'POSITION_MISMATCH'), ((0, None), record, {'qty': 3}, 'POSITION_MISMATCH'),
            ((3, 100), record, None, 'UNMATCHED_HOLDING'), ((3, 100), record, {'qty': 2}, 'UNMATCHED_HOLDING')):
        with fails(code):
            observe(held, saved, carried)


@pytest.mark.parametrize('carried', [None, {'qty': 1}])
@pytest.mark.parametrize('case', ['pending', 'orders', 'holding', 'identity'])
def test_account_unknown_or_changed_is_blocked(case, carried):
    held = (1, 100) if carried else (0, None)
    record = {'position': carried} if carried else None
    reader = FakeReader([held, (2, 100) if case == 'holding' else held], orders=1 if case == 'orders' else 0)
    with fails('BROKER_CHANGED_OR_OPEN'):
        guard.observe_account(reader, lambda: 1 if case == 'pending' else 0,
                              lambda: ('other',) if case == 'identity' else reader.ids,
                              compare, record, carried, '2027-01-04')


NIGHT = moment('2026-12-24T16:00:00')


def held_ledger(root, open_order=False, halt=False):
    """Two filled buys of the live R4 book and the status file the running version published."""
    from tools.swing_live_ledger import Ledger
    from tools.swing_live_policy import engine

    folder = root / '2026-12-24'
    folder.mkdir(parents=True)
    ledger = Ledger(folder, 'LIVE/r4', lambda: NIGHT)
    ledger.log('session', date='2026-12-24', cash=10_000_000, realized=0, position=None, **engine('costs'))
    ledger.log('plan', anchor=100_000, weights=[10, 10, 10, 20, 20, 30], signal=None)
    for stage, (limit, qty) in enumerate(((90_000, 11), (89_300, 11)), 1):
        ledger.log('intent', id=f'b{stage}', side='buy', stage=stage, limit=limit, qty=qty, reason='ENTRY', plan=1)
        ledger.log('accepted', id=f'b{stage}')
        if not open_order or stage == 1:
            ledger.log('fill', id=f'b{stage}', filled=qty, amount=limit*qty)
    if halt:
        ledger.log('halt', reason='MISMATCH')
    p = ledger.state.position
    return dict(date='2026-12-24', mode='LIVE', policy='r4', openOrders=[],
                position=dict(qty=p['qty'], avg=p['avg'], stage=p['stage'], stopPrice=None, day=1))


def carried(root, record, exposure=('LIVE/r4',)):
    return guard.carried_position(root, record, list(exposure), 'r4', lambda: NIGHT)


def test_new_version_continues_the_recorded_position(tmp_path):
    from tools.swing_live_ledger import exposed
    from tools.swing_preflight import reconcile

    record = held_ledger(tmp_path)
    books = exposed(tmp_path, '2026-12-24', lambda: NIGHT)
    kept = carried(tmp_path, record, books)
    assert (kept['qty'], kept['stage'], kept['entry'], kept['anchor']) == (22, 2, '2026-12-24', 100_000)
    held = (22, record['position']['avg'])
    reader = FakeReader([held, held])
    guard.observe_account(reader, lambda: 0, lambda: reader.ids, reconcile, record, kept, '2026-12-24')
    assert guard.carried_position(tmp_path, None, [], 'r4', lambda: NIGHT) is None
    assert carried(tmp_path, dict(record, position=None), ()) is None
    with fails('UNMATCHED_HOLDING'):
        guard.carried_position(tmp_path, None, ['LIVE/r4'], 'r4', lambda: NIGHT)


@pytest.mark.parametrize('change', [
    dict(mode='HALTED'), dict(mode='DRY_RUN'), dict(policy='one-share-test'), dict(position=None),
    dict(exposure=()), dict(exposure=('LIVE/one-share-test',)), dict(exposure=('LIVE/r4', 'LIVE/one-share-test'))])
def test_holding_outside_the_live_book_is_blocked(tmp_path, change):
    record = held_ledger(tmp_path)
    exposure = change.pop('exposure', ('LIVE/r4',))
    with fails('UNMATCHED_HOLDING'):
        carried(tmp_path, dict(record, **change), exposure)


@pytest.mark.parametrize('field,value', [('qty', 21), ('stage', 1), ('avg', 80_000)])
def test_holding_read_differently_by_the_new_version_is_blocked(tmp_path, field, value):
    record = held_ledger(tmp_path)
    record['position'][field] = value
    with fails('HOLDING_REPLAY'):
        carried(tmp_path, record)


@pytest.mark.parametrize('case', ['open', 'halt', 'torn'])
def test_unresolved_holding_is_blocked(tmp_path, case):
    record = held_ledger(tmp_path, open_order=case == 'open', halt=case == 'halt')
    if case == 'torn':
        with (tmp_path / '2026-12-24' / 'events.jsonl').open('a') as stream:
            stream.write('{"type":')
    with fails('HOLDING_UNRESOLVED'):
        carried(tmp_path, record)


def test_unset_condition_is_read_as_empty_but_other_missing_values_are_not(monkeypatch):
    from tools import swing_wave_timer as timer

    monkeypatch.setattr(timer.subprocess, 'run', lambda *a, **k: SimpleNamespace(returncode=0, stdout='ExecStart=x\n'))
    assert timer.properties('unit', ('ExecStart', 'ExecCondition')) == dict(ExecStart='x', ExecCondition='')
    with fails('TIMER_PROPERTY'):
        timer.properties('unit', ('ExecStart', 'DropInPaths'))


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


def test_only_the_chosen_r5_book_may_be_added(tmp_path):
    from tools.selected_paper import choose
    day = date(2026, 12, 28)
    base = {'r4.json': 'old', 'selection.json': 'r4'}
    current = {**base, 'r5.json': 'new', 'r5-status.json': 'new'}
    extra = books.R5_BOOK['010060']
    assert books.check_tree(base, current, day, extra=extra) == (2, 0)
    for wrong in (dict(extra=frozenset()), dict(extra=books.R5_BOOK.get('005850', frozenset()))):
        with fails('BOOKS_UNEXPECTED_ADDITION'):
            books.check_tree(base, current, day, **wrong)
    current['selection.json'] = 'r5'
    with fails('BOOKS_HISTORY_EDITED'):
        books.check_tree(base, current, day, extra=extra)
    assert books.check_tree(base, current, day, extra=extra, chosen=True) == (2, 1)
    assert not books.r5_chosen(tmp_path, '010060')
    (tmp_path/'010060').mkdir()
    (tmp_path/'symbols.json').write_text('{"010060": "OCI홀딩스"}')
    choose(tmp_path, '010060', 'r4', 0)
    assert not books.r5_chosen(tmp_path, '010060')
    choose(tmp_path, '010060', 'r5', 1)
    assert books.r5_chosen(tmp_path, '010060')
    file = tmp_path/'010060/forward/selection.json'
    file.write_text(file.read_text().replace('PAPER_ONLY', 'LIVE'))
    assert not books.r5_chosen(tmp_path, '010060')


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
        'switch.sh': 'source "$first/wave7/env.sh"\noffline_live\nfor u in "${units[@]}";do\n install -Dm600 "$ops/candidate/$u.conf" "$sys/$u.service.d/config"\ndone\ninstall -m600 "$ops"/candidate/*.service "$sys/"\nsystemctl --user daemon-reload\nfor u in "${units[@]}" "${jobs[@]}" "${cover[@]}" prism-kis-titles prism-kis-compare;do :;done\nfor t in x prism-oci-practice y; do :; done\npython3 "$dep/guard-ops.py"\necho "$sha" > "$R/activated"\n',
        'local-post.sh': 'source "$first/wave7/env.sh"\necho "$sha" > "$R/local-post-ok"\n',
        'books-check.py': '# synthetic original\n',
        'check-config.py': 'assert count==46\n',
        'configure.sh': 'for f in "$ops"/candidate/*.timer;do cmp "$f" "$sys/$(basename "$f")";done\n'
                        'echo "$sha" > "$R/configured"\n',
    }
    files['switch.sh'] = files['switch.sh'].replace(
        '/$u.service.d/config"', '/$u.service.d/$' + '{pins}' + 'z'*24 + '-ops-$v.conf"')
    for name, contents in files.items():
        (wave / name).write_text(contents)
    return repo, migration, old, wave, sha


def test_wave_adapter_injects_barriers_without_touching_prior_wave(tmp_path):
    repo, migration, old, wave, sha = wave_fixture(tmp_path)
    adapter.integrate(wave, 6, repo, migration, tmp_path / 'guard-ops-source.py')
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
        for directory in (wave / 'candidate', wave / 'prior', tmp_path / 'sys'):
            directory.mkdir()
        for directory in (wave / 'candidate', wave / 'prior', tmp_path / 'sys'):
            for name in ('synthetic.service', 'synthetic.timer'):
                (directory / name).write_text('synthetic')
        (wave / 'paths.tsv').write_text('')
        env = dict(os.environ, first=str(tmp_path), runner=str(runner), st=str(tmp_path / 'state'),
                   proof=str(tmp_path / 'proof'), old='a'*40, sha=sha, prod=str(tmp_path / 'prod'),
                   ops=str(wave), sys=str(tmp_path / 'sys'), CALLS=str(log))
        subprocess.run(['bash', '-c', 'set -e; source "$1"; units=(); offline_begin; offline_verify; offline_end; migrate verify',
                        '_', str(wave / 'env.sh')], env=env, check=True)
        args = log.read_text().splitlines()
        assert 'begin' in args and 'verify' in args and 'end' in args
        assert '--new' in args and sha in args and str(wave / 'books-check.py') in args
    with fails('WAVE_ALREADY_INTEGRATED'):
        adapter.integrate(wave, 6, repo, migration, tmp_path / 'guard-ops-source.py')


def test_wave_adapter_refuses_used_or_unexpected_wave(tmp_path):
    repo, migration, old, wave, _ = wave_fixture(tmp_path)
    original = (wave / 'activate.sh').read_text()
    (wave / 'configured').touch()
    with fails('WAVE_ALREADY_USED'):
        adapter.integrate(wave, 6, repo, migration, tmp_path / 'guard-ops-source.py')
    (wave / 'configured').unlink()
    (wave / 'activate.sh').write_text('source "$first/wave7/env.sh"\nunknown layout\n')
    with fails('WAVE_PROMOTION'):
        adapter.integrate(wave, 6, repo, migration, tmp_path / 'guard-ops-source.py')
    assert (wave / 'env.sh').read_text() == 'export R="$first/wave7"\n'
    (wave / 'activate.sh').write_text(original)
    with fails('WAVE_NUMBER'):
        adapter.integrate(wave, 5, repo, migration, tmp_path / 'guard-ops-source.py')
    (wave / 'books-check.py').unlink()
    (wave / 'books-check.py').symlink_to(old / 'env.sh')
    with fails('WAVE_FILE'):
        adapter.integrate(wave, 6, repo, migration, tmp_path / 'guard-ops-source.py')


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
        policy: str = 'r4'
        no_buy_dates: tuple = ('2026-12-25',)
        emergency_stop_pct: float | None = None
    record = dict(rules=dict(noBuyDates=['2026-12-25', '2027-01-04'], emergency=8))
    calls, active = [], dict(policy='r4', file='standing.json')
    def private(path):
        assert path == tmp_path / active['file']
    def standing(cfg, now):
        calls.append(cfg)
        return dict(binding='a'*64)
    install_module(monkeypatch, 'swing_health', calendar_info=lambda now: (None, None, None))
    install_module(monkeypatch, 'swing_live_policy', Config=Config)
    install_module(monkeypatch, 'swing_live_approval', private=private, standing=standing,
                   STANDING=dict(r4='standing.json', r5='standing-r5.json'))
    install_module(monkeypatch, 'swing_live_executor', standing_policy=lambda root, clock: active['policy'])
    install_module(monkeypatch, 'swing_live_ledger', control=lambda path: record)
    monkeypatch.setattr(guard, 'revision', lambda *a: None)
    monkeypatch.setattr(guard, 'stopped_services', lambda: None)
    active.update(policy='r5', file='standing-r5.json')
    cfg, _ = guard.static_check(tmp_path, 'a'*40, 'b'*40, moment('2027-01-04T16:00:00'))
    assert cfg.policy == 'r5'
    calls.clear()
    active.update(policy='r4', file='standing.json')
    cfg, _ = guard.static_check(tmp_path, 'a'*40, 'b'*40, moment('2027-01-04T16:00:00'))
    assert cfg.policy == 'r4' and cfg.no_buy_dates == ('2026-12-25', '2027-01-04') and cfg.emergency_stop_pct == 8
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
    cfg = SimpleNamespace(root=tmp_path, policy='r4')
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
                     'for u in "${units[@]}";do\n install -Dm600 "$ops/candidate/$u.conf" "$sys/$u.service.d/config"\ndone\n'
                     'install -m600 "$ops"/candidate/*.service "$sys/"\n'
                     'systemctl --user daemon-reload\n'
                     'for u in "${units[@]}" "${jobs[@]}" "${cover[@]}" prism-kis-titles prism-kis-compare;do :;done\n'
                     'for t in x prism-oci-practice y; do :; done\n'
                     'python3 "$dep/guard-ops.py"\n'
                     'echo "$sha" > "$R/activated"\n'
                     '# WorkingDirectory "$prod" "$sha" ' + pin + '\n',
        'local-post.sh': 'source "$HOME/wave6/env.sh"\n'
                         'echo "$sha" > "$R/local-post-ok"\n',
        'render.py': '# old,sha,prod old[:8] sha[:8] WorkingDirectory={prod}\n',
        'check-config.py': 'assert count==46\n',
        'books-check.py': '# synthetic\n',
        'ui.py': '# synthetic\n',
        'ui-books.py': '# synthetic\n',
        'books-verify.mjs': '// synthetic\n',
        'configure.sh': 'source "$HOME/wave6/env.sh"\n'
                        '# tools.swing_services.units "$sha"\n'
                        'for f in "$ops"/candidate/*.timer;do cmp "$f" "$sys/$(basename "$f")";done\n'
                        'echo "$sha" > "$R/configured"\n',
        'precheck.sh': 'source "$HOME/wave6/env.sh"\n'
                       '# paths.tsv WorkingDirectory\n'
                       'offline_live\n',
    }
    for name in ('stage.sh', 'gate.sh', 'run-step.sh', 'run-ui.sh'):
        files[name] = 'source "$HOME/wave6/env.sh"\n'
    files['switch.sh'] = files['switch.sh'].replace(
        '/$u.service.d/config"', '/$u.service.d/$' + '{pins}' + pin + '$v.conf"')
    for name, content in files.items():
        (base / name).write_text(content)
    return root, base, pin


def test_generator_creates_only_new_wave_and_pins_versions(tmp_path):
    fixture = tmp_path / 'fixture'
    fixture.mkdir()
    repo, migration, _, _, _ = wave_fixture(fixture)
    root, base, pin = generated_source(tmp_path)
    before = {p.name: p.read_bytes() for p in base.iterdir()}
    wave = adapter.generate(root, 6, repo, migration, tmp_path / 'guard-ops-source.py')
    assert wave == root / 'wave7'
    assert before == {p.name: p.read_bytes() for p in base.iterdir()}
    assert not (wave / 'live-off.sh').exists() and not (wave / 'live-on.sh').exists()
    assert pin in (wave / 'prepare.sh').read_text()
    switch = (wave / 'switch.sh').read_text()
    assert 'zzzz' + pin in switch and 'prism-oci-live' in switch and 'prism-oci-practice' not in switch
    assert 'z'*24 + '-ops-' in switch
    assert 'z'*24 + '-ops-' in (wave / 'env.sh').read_text()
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
        adapter.generate(root, 6, repo, migration, tmp_path / 'guard-ops-source.py')


def test_generator_rejects_unverified_base_and_drift(tmp_path):
    fixture = tmp_path / 'fixture'
    fixture.mkdir()
    repo, migration, _, _, _ = wave_fixture(fixture)
    root, base, _ = generated_source(tmp_path)
    (base / 'local-post-ok').write_text('b'*40)
    with fails('BASE_NOT_VERIFIED'):
        adapter.generate(root, 6, repo, migration, tmp_path / 'guard-ops-source.py')
    (base / 'local-post-ok').write_text('a'*40)
    (base / 'render.py').write_text('# changed layout\n')
    with fails('RENDER_VERSION'):
        adapter.generate(root, 6, repo, migration, tmp_path / 'guard-ops-source.py')
    assert not (root / 'wave7').exists()

def test_generated_books_provider_is_pinned(tmp_path):
    fixture = tmp_path / 'fixture'
    fixture.mkdir()
    repo, migration, _, _, _ = wave_fixture(fixture)
    root, _, _ = generated_source(tmp_path)
    wave = adapter.generate(root, 6, repo, migration, tmp_path / 'guard-ops-source.py')
    (migration / 'publish.py').write_text('# changed synthetic provider\n')
    result = subprocess.run([sys.executable, '-B', str(wave / 'books-check.py')],
                            capture_output=True, text=True)
    assert result.returncode != 0 and 'PROVIDER_CHANGED' in result.stderr


def test_guard_ops_changes_only_timer_expectations(tmp_path):
    source = tmp_path / 'guard-ops-source.py'
    original = source.read_text()
    patched = adapter.guarded_ops(source)
    assert source.read_text() == original
    assert "assert prop('prism-oci-live.service','ActiveState')=='inactive'" in patched
    assert "assert prop('prism-oci-live.timer','UnitFileState')=='enabled'" in patched
    assert "assert prop('prism-oci-live.timer','ActiveState')=='active'" in patched
    assert ("assert prop('prism-oci-practice.timer','UnitFileState')=='disabled' and "
            "prop('prism-oci-practice.timer','ActiveState')=='inactive'") in patched
    # The disabled practice unit is unloaded, so only its file can be read; live is now loaded.
    calls = []
    exec(patched[patched.index('for short'):patched.index('print(')],
         dict(file_check=lambda: calls.append('file'), loaded_check=lambda: calls.append('loaded')))
    assert calls == ['loaded', 'file', 'loaded']
    source.write_text(original + '# changed\n')
    with fails('GUARD_OPS_HASH'):
        adapter.guarded_ops(source)


def test_begin_checks_timers_before_broker(state, monkeypatch, tmp_path):
    root, proof = state
    calls = []
    monkeypatch.setattr(guard, 'static_check', lambda *a: (object(), {}))
    def blocked():
        raise guard.GuardError('PRACTICE_TIMER')
    monkeypatch.setattr(guard, 'timer_services', blocked)
    monkeypatch.setattr(guard, 'broker_check', lambda *a: calls.append('broker'))
    with fails('PRACTICE_TIMER'):
        guard.run('begin', root, 'a'*40, 'b'*40, proof, tmp_path / 'production')
    assert calls == [] and not proof.exists()


def research_repo(repo):
    unit_dir = repo / 'tools/swing_services'
    unit_dir.mkdir(parents=True)
    (unit_dir / 'units.py').write_text("# 'kis-research'\n")
    (unit_dir / 'launch.sh').write_text('# tools.swing_research_bars\n')
    (repo / 'tools/swing_research_bars.py').write_text('# synthetic\n')
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1')
    def run(*args):
        return subprocess.run(['git', '-C', str(repo), *args], check=True,
                              capture_output=True, text=True, env=env).stdout.strip()
    return commit(run, 'research')


def test_research_wave_persists_all_changes_and_enables_last(tmp_path):
    fixture = tmp_path / 'fixture'
    fixture.mkdir()
    repo, migration, _, _, _ = wave_fixture(fixture)
    research_repo(repo)
    root, base, _ = generated_source(tmp_path)
    source = tmp_path / 'guard-ops-source.py'
    wave = adapter.generate(root, 6, repo, migration, source, 'prism-kis-research')
    configure = (wave / 'configure.sh').read_text()
    switch = (wave / 'switch.sh').read_text()
    post = (wave / 'local-post.sh').read_text()
    env = (wave / 'env.sh').read_text()
    assert 'tools.swing_wave_timer render' in configure
    assert 'swing_research_preinstall' in configure
    assert 'swing_install_precheck' in switch
    assert 'research-archive.conf' in switch
    assert 'prism-kis-research.timer' in switch
    assert post.index('offline_end') < post.index('enable --now prism-kis-research.timer')
    assert post.index('enable --now prism-kis-research.timer') < post.index('local-post-ok')
    assert 'swing_install_precheck && swing_guard begin && swing_install_precheck' in env
    assert 'assert count == (48' in (wave / 'check-config.py').read_text()
    assert not (base / 'configured').exists()
    for shell in wave.glob('*.sh'):
        subprocess.run(['bash', '-n', str(shell)], check=True)


def test_research_generation_rejects_missing_code_and_unknown_timer(tmp_path):
    fixture = tmp_path / 'fixture'
    fixture.mkdir()
    repo, migration, _, _, _ = wave_fixture(fixture)
    root, _, _ = generated_source(tmp_path)
    source = tmp_path / 'guard-ops-source.py'
    with fails('NEW_TIMER'):
        adapter.generate(root, 6, repo, migration, source, 'other')
    with pytest.raises((FileNotFoundError, guard.GuardError)):
        adapter.generate(root, 6, repo, migration, source, 'prism-kis-research')
    assert not (root / 'wave7').exists()


def test_generated_check_config_accepts_only_complete_matching_research_pair(tmp_path):
    repo, migration, _, wave, _ = wave_fixture(tmp_path)
    check = """from pathlib import Path
import os,sys
root=Path(os.environ['R'])
orig=root/'prior'
dst=root/sys.argv[1]
old,sha=os.environ['old'],os.environ['sha']
count=0
for p in orig.iterdir():
 if p.name in ('stage','mcp','quick'):continue
 body=p.read_text().replace((root/'base-tree').read_text().strip(),os.environ['tree']).replace(old,sha).replace(old[:8],sha[:8])
 assert (dst/p.name).read_text()==body,p.name
 count+=1
assert count==46
print(count,'approved configuration matches')
"""
    (wave / 'check-config.py').write_text(check)
    adapter.integrate(wave, 6, repo, migration, tmp_path / 'guard-ops-source.py')
    prior, candidate = wave / 'prior', wave / 'candidate'
    prior.mkdir()
    candidate.mkdir()
    (wave / 'base-tree').write_text('old-tree')
    for i in range(46):
        for directory in (prior, candidate):
            (directory / ('item-' + str(i))).write_text('synthetic')
    env = dict(os.environ, R=str(wave), old='a'*40, sha='b'*40, tree='new-tree')
    def run():
        return subprocess.run([sys.executable, '-B', str(wave / 'check-config.py'), 'candidate'],
                              capture_output=True, text=True, env=env)
    assert run().returncode == 0
    for directory in (prior, candidate):
        (directory / 'prism-kis-research.service').write_text('synthetic')
    assert run().returncode != 0
    for directory in (prior, candidate):
        (directory / 'prism-kis-research.timer').write_text('synthetic')
    assert run().returncode == 0
    (candidate / 'prism-kis-research.timer').write_text('different')
    assert run().returncode != 0


def test_research_archive_and_version_pins(tmp_path):
    from tools import swing_wave_timer as timer

    candidate, system = tmp_path / 'candidate', tmp_path / 'system'
    candidate.mkdir()
    system.mkdir()
    prod = tmp_path / 'release'
    archive = str(tmp_path / 'archive with spaces')
    env = 'PRISM_CHART_ARCHIVE="' + archive + '"'
    for ext in ('service', 'timer'):
        name = timer.NAME + '.' + ext
        for directory in (candidate, system):
            (directory / name).write_text('synthetic ' + ext)
    config = timer.archive_config(archive)
    (candidate / 'research-archive.conf').write_text(config)
    dropin = system / (timer.NAME + '.service.d')
    dropin.mkdir()
    (dropin / 'archive.conf').write_text(config)
    sha = 'b'*40
    state = {'ActiveState': 'inactive', 'UnitFileState': 'disabled',
             'Triggers': timer.NAME + '.service'}
    overrides = {}
    def props(unit, names):
        if unit == timer.SOURCE:
            row = {'Environment': env}
        elif unit.endswith('.timer') and 'ActiveState' in names:
            row = state
        elif unit.endswith('.service') and 'WorkingDirectory' in names:
            row = dict(WorkingDirectory=str(prod), ExecStart='start ' + sha, ExecCondition='',
                       DropInPaths=str(dropin / 'archive.conf'), Environment=env)
        else:
            row = dict(LoadState='loaded', FragmentPath=str(system / unit))
        return {name: overrides.get((unit, name), row[name]) for name in names}
    timer.verify(candidate, system, prod, sha, props=props)
    with fails('TIMER_STATE'):
        timer.verify(candidate, system, prod, sha, enabled=True, props=props)
    with fails('ARCHIVE_PIN'):
        timer.verify(candidate, system, prod, 'c'*40, props=props)
    overrides[(timer.NAME + '.service', 'DropInPaths')] = str(dropin / 'archive.conf') + ' /other'
    with fails('ARCHIVE_PIN'):
        timer.verify(candidate, system, prod, sha, props=props)
    overrides.clear()
    (dropin / 'archive.conf').write_text('changed')
    with fails('ARCHIVE_CONTENT'):
        timer.verify(candidate, system, prod, sha, props=props)
    (dropin / 'archive.conf').write_text(config)
    (candidate / 'research-archive.conf').unlink()
    state.update(ActiveState='active', UnitFileState='enabled')
    timer.verify(candidate, system, prod, sha, enabled=True, existing=True, props=props)
    state['Triggers'] = 'other.service'
    with fails('TIMER_TRIGGER'):
        timer.verify(candidate, system, prod, sha, enabled=True, existing=True, props=props)


def test_research_archive_render_is_private_and_never_overwrites(tmp_path):
    from tools import swing_wave_timer as timer

    output = tmp_path / 'research-archive.conf'
    archive = str(tmp_path / 'archive%name')
    def props(unit, names):
        assert unit == timer.SOURCE and names == ('Environment',)
        return {'Environment': 'PRISM_CHART_ARCHIVE="' + archive + '"'}
    timer.render(output, props)
    assert output.stat().st_mode & 0o077 == 0
    assert '%%' in output.read_text()
    with pytest.raises(FileExistsError):
        timer.render(output, props)
    for value in ('PRISM_CHART_ARCHIVE=relative',
                  'PRISM_CHART_ARCHIVE=/one PRISM_CHART_ARCHIVE=/two',
                  'OTHER=/one'):
        with pytest.raises(guard.GuardError):
            timer.archive_value(value)


def test_install_precheck_rejects_new_dropin_and_changed_prior(tmp_path):
    repo, migration, _, wave, sha = wave_fixture(tmp_path)
    adapter.integrate(wave, 6, repo, migration, tmp_path / 'guard-ops-source.py')
    system = tmp_path / 'system'
    system.mkdir()
    prior = wave / 'prior'
    candidate = wave / 'candidate'
    prior.mkdir()
    candidate.mkdir()
    old = 'a'*40
    old_release = tmp_path / 'prism-mi' / ('release-' + old[:8])
    unit_dir = system / 'synthetic.service.d'
    unit_dir.mkdir()
    old_file = unit_dir / 'old.conf'
    old_file.write_text('prior')
    (prior / 'synthetic.conf').write_text('prior')
    for directory in (prior, candidate, system):
        (directory / 'other.service').write_text('same')
        (directory / 'other.timer').write_text('same')
    (wave / 'paths.tsv').write_text('synthetic\t' + str(old_release) + '\t' + str(old_file) + '\n')
    fakebin = tmp_path / 'bin'
    fakebin.mkdir()
    systemctl = fakebin / 'systemctl'
    systemctl.write_text('#!/bin/sh\nprintf "%s\\n" "$EXPECTED_DROPIN"\n')
    systemctl.chmod(0o700)
    env = dict(os.environ, PATH=str(fakebin) + ':/usr/bin:/bin', HOME=str(tmp_path),
               EXPECTED_DROPIN=str(old_file), ops=str(wave), sys=str(system), old=old,
               v=sha[:8], pins='pin')
    def check():
        return subprocess.run(['bash', '-c', 'source "$1"; units=(synthetic); swing_install_precheck',
                               '_', str(wave / 'env.sh')], env=env, capture_output=True).returncode
    assert check() == 0
    new_file = unit_dir / ('pin' + 'z'*24 + '-ops-' + sha[:8] + '.conf')
    new_file.write_text('unexpected')
    assert check() != 0
    new_file.unlink()
    (system / 'other.service').write_text('changed')
    assert check() != 0
    (system / 'other.service').write_text('same')
    (wave / 'paths.tsv').write_text('')
    assert check() != 0


# Several live stocks

EVENING = moment('2026-12-23T18:00:00')
SWITCH = ('a'*40, 'b'*40)


@pytest.fixture
def holding(world, monkeypatch, tmp_path):  # noqa: F811
    """OCI is flat, 에스엘 holds shares after a day. `guard` runs with the real records, approvals and comparison."""
    from tools import swing_live_approval as approval, swing_live_kis as kis, swing_preflight as preflight
    old = os.umask(0o077)
    two(world)
    world.at('09:01:00', world.move, SL, below(SL, 2))
    world.at('15:30:30')
    world.at('15:33:00')
    world.run()
    world.now, answer = EVENING, world.answer

    def broker(req):
        data = answer(req)
        for row in data.get('output1', []) if 'hldg_qty' in str(data) else []:
            row['pchs_avg_pric'] = str(world.averages[row['pdno']])
        return data

    class Reader(preflight.KisReader):
        def __init__(self):
            login = kis.penny.Broker()
            self.ids, self.client = login.ids, login.client
            self.client._get_json = broker

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return world.now
    world.averages = {SL: world.book(SL).state.position['avg']}
    for at, name, value in ((preflight, 'KisReader', Reader), (guard, 'datetime', Clock),
                            (guard, 'revision', lambda *a: None),
                            (guard, 'stopped_services', lambda: None), (guard, 'timer_services', lambda: None),
                            (guard, 'completed_services', lambda *a: None)):
        monkeypatch.setattr(at, name, value)
    private_file(world.root / 'standing.json', json.dumps(dict(at='2026-12-01T18:00:00+09:00')))
    proof = tmp_path / 'proof' / 'snapshot.json'
    proof.parent.mkdir(mode=0o700)
    world.proof, world.logins = proof, 0
    world.guard = lambda action, at=proof: guard.run(action, world.root, *SWITCH, at, tmp_path / 'production')
    world.folder = world.cfg(SL).root

    def end(ticker):
        approval.revoke(world.cfg(ticker), world.clock, ask=lambda _: f'{ticker} 승인 해제')
    world.end = end
    assert world.held[SL] and not world.held[OCI]
    yield world
    os.umask(old)


def test_every_stock_is_checked_over_one_login(holding):
    holding.guard('begin')
    assert holding.logins == 1
    proof = json.loads(holding.proof.read_text())
    assert set(proof) == {'version', 'old', 'new', 'snapshot', 'others'} and set(proof['others']) == {SL}
    assert set(proof['snapshot']) == {'standing', 'daily'} and set(proof['others'][SL]) == {'daily'}
    for action in ('check', 'verify', 'end'):
        holding.guard(action)
    assert holding.logins == 1


@pytest.mark.parametrize('change', ['events', 'approval', 'new day', 'left'])
def test_a_changed_folder_of_the_second_stock_stops_the_guard(holding, change):
    holding.guard('begin')
    if change == 'events':
        with (holding.folder / '2026-12-23/events.jsonl').open('a') as f:
            f.write(' ')
    elif change == 'approval':
        os.utime(holding.folder / 'standing-r5.json')
        holding.guard('verify')         # the same bytes
        (holding.folder / 'standing-r5.json').write_text((holding.folder / 'standing-r5.json').read_text() + ' ')
    elif change == 'new day':
        (holding.folder / '2026-12-24').mkdir()
    else:
        shutil.move(holding.folder, holding.root.parent / 'elsewhere')
    with fails('PROOF_MISMATCH'):
        holding.guard('verify')


def test_the_folder_of_the_second_stock_must_not_change_during_the_inquiries(holding, monkeypatch):
    real = guard.broker_check

    def slow(cfg, *rest):
        (holding.folder / '2026-12-24').mkdir(exist_ok=True)
        return real(cfg, *rest)
    monkeypatch.setattr(guard, 'broker_check', slow)
    with fails('STATE_CHANGED'):
        holding.guard('begin')
    assert not holding.proof.exists()


def test_the_broker_must_agree_for_the_second_stock(holding):
    holding.held[SL] += 1
    with fails('POSITION_MISMATCH'):
        holding.guard('begin')
    holding.held[SL] -= 1
    holding.averages[SL] *= 1.01
    with fails('POSITION_MISMATCH'):
        holding.guard('begin')
    assert not holding.proof.exists()


def test_shares_without_an_approval_are_checked_and_a_finished_stock_is_not(holding):
    holding.end(SL)
    holding.guard('begin')
    assert set(json.loads(holding.proof.read_text())['others']) == {SL}
    holding.proof.unlink()
    holding.held[SL] += 1
    with fails('POSITION_MISMATCH'):
        holding.guard('begin')
    record = holding.folder / '2026-12-23/arm.json'
    shutil.move(holding.folder, holding.root.parent / 'elsewhere')
    holding.guard('begin')              # approved by nobody and without shares in its records
    assert not record.exists() and 'others' not in json.loads(holding.proof.read_text())


def test_an_approval_that_does_not_fit_the_new_version_blocks(holding, monkeypatch):
    from tools import swing_live_symbols as symbols
    from tools.swing_live_ledger import control
    path = holding.folder / 'standing-r5.json'
    record = control(path)
    path.write_text(json.dumps(dict(record, rules=dict(record['rules'], source='x'))))
    with pytest.raises(ValueError):
        holding.guard('begin')
    path.write_text(json.dumps(record))
    monkeypatch.setattr(symbols, 'own_days', lambda ticker: {'2027-03-02'} if ticker == SL else set())
    with fails('STANDING_DATES'):       # a day that only this stock has came with the new version
        holding.guard('begin')
    assert not holding.proof.exists()


def test_the_proof_is_not_kept_in_the_folder_of_another_stock(holding):
    with fails('PROOF_LOCATION'):
        holding.guard('begin', holding.folder / 'proof.json')
    assert not (holding.folder / 'proof.json').exists()


def test_the_proof_of_oci_alone_has_the_old_form(holding):
    shutil.move(holding.folder, holding.root.parent / 'elsewhere')
    holding.guard('begin')
    assert json.loads(holding.proof.read_text()) == dict(
        version=1, old=SWITCH[0], new=SWITCH[1], snapshot=guard.snapshot(holding.root))
    holding.guard('verify')
