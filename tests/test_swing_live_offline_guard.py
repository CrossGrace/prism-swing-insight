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
    for name in ('standing-a1.json', 'standing-r10.json'):
        private_file(root / name, '{}')
        assert guard.snapshot(root) != old
        (root / name).unlink()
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


# A release that changes the rules, and one while an approval is not in force

REVISION = guard.revision       # before a fixture replaces it
POLICY, SESSION, MORNING_FILE = guard.PROTECTED[0], 'tools/r5_session.py', 'tools/swing_morning.py'
SIXTH_FILE, SEVENTH_FILE = 'tools/swing_live_r6.py', 'tools/swing_live_r7.py'
NOON, BEFORE_OPEN = moment('2026-12-25T12:00:00'), moment('2026-12-24T07:30:00')


class Release:
    """Two versions of the bound files in a real repository and the whole command, on the records of `holding`."""

    def __init__(self, world, repo, git, production, capsys):
        self.world, self.repo, self.git, self.production, self.capsys = world, repo, git, production, capsys
        (repo / 'plain.txt').write_text('bound to nothing')
        self.old = commit(git, 'old')
        self.change('notes.txt')

    def change(self, *names, gone=()):
        for name in names:
            with (self.repo / name).open('a') as f:
                f.write('\n# changed\n')
        for name in gone:
            (self.repo / name).unlink()
        self.new = commit(self.git, 'new')

    def ask(self, action, *changes):
        """The line that says it, without its first word. Nothing private may be in any output."""
        self.capsys.readouterr()
        code = guard.main([action, '--root', str(self.world.root), '--proof', str(self.world.proof), '--production', str(self.production),
                           '--old', self.old, '--new', self.new, *(['--changes', ','.join(changes)] if changes else [])])
        out, err = self.capsys.readouterr()
        secret = [str(self.world.root.parent), 'fixture', '35', '+09:00', *(
            json.loads(path.read_text())[key] for path in self.world.root.parent.glob('prism-live-*/standing-*.json')
            for key in ('at', 'binding') if '"binding"' in path.read_text())]
        assert not [text for text in secret if text and text in out + err]
        if code:
            assert not out and err.count('\n') == 1 and err.startswith('SWING_GUARD_BLOCKED ')
            return err.removeprefix('SWING_GUARD_BLOCKED ').strip()
        *ends, ok = out.splitlines()
        assert not err and ok == 'SWING_GUARD_OK ' + action and len(ends) <= 1
        return ends[0].removeprefix('SWING_GUARD_ENDS ') if ends else 'OK'

    def proof(self):
        return json.loads(self.world.proof.read_text())

    def meanwhile(self, monkeypatch, action):
        """Something happens after the first look at the approvals."""
        real = guard.broker_check
        done = []

        def slow(*args):
            if not done:
                done.append(action())
            return real(*args)
        monkeypatch.setattr(guard, 'broker_check', slow)


@pytest.fixture
def release(holding, monkeypatch, tmp_path, capsys):
    from tools import swing_live_approval as approval
    repo = approval.REPO
    monkeypatch.setattr(guard, 'REPO', repo)
    monkeypatch.setattr(guard, 'revision', REVISION)
    return Release(holding, repo, fake_git(repo), tmp_path / 'production', capsys)


def held_by_oci(world):
    """The next day OCI buys as well."""
    assert world.morning('2026-12-24') == 0
    world.at('09:01:00', world.move, OCI, below(OCI, 2))
    world.at('15:30:30')
    world.at('15:33:00')
    world.run()
    world.now = moment('2026-12-24T18:00:00')
    world.averages = {t: world.book(t).state.position['avg'] for t in (OCI, SL)}
    assert world.held[OCI] and world.held[SL]


def edited(world, ticker, /, **rules):
    """The approval as if the running version had these rules."""
    from tools.swing_live_ledger import control
    path = world.cfg(ticker).root / 'standing-r5.json'
    record = control(path)
    private_file(path, json.dumps(dict(record, rules={**record['rules'], **rules})))


def test_the_files_of_every_approval():
    from tools.swing_live_approval import sources
    five = (*guard.PROTECTED, 'tools/swing_live_r5.py', SESSION, 'tools/r5_packet.py')
    seven = (*five, SIXTH_FILE, SEVENTH_FILE)
    assert [sources(OCI, p) for p in ('r4', 'r5', 'r6', 'r7')] == [guard.PROTECTED, five, seven[:-1], seven]
    assert [sources(SL, p) for p in ('r5', 'r6', 'r7')] == [(*names, MORNING_FILE) for names in (five, seven[:-1], seven)]
    eight = (*five, 'tools/swing_live_a1.py')
    assert sources(OCI, 'a1') == eight and sources(SL, 'a1') == (*eight, MORNING_FILE)
    nine = (*eight, 'tools/swing_live_r10.py')
    assert sources(OCI, 'r10') == nine and sources(SL, 'r10') == (*nine, MORNING_FILE)
    core = 'tools/swing_live_h1.py'         # H1 alone, so an approval of R10 knows nothing of it
    assert sources(OCI, 'r10', 20) == (*nine, core) and sources(SL, 'r10', 20) == (*nine, MORNING_FILE, core)
    assert set(guard.bound_files()) == {*seven, *nine[-2:], MORNING_FILE, core} and len(guard.bound_files()) == 13


def test_a_release_that_changes_no_rule_needs_no_names(release):
    assert release.ask('begin') == 'OK'
    assert set(release.proof()) == {'version', 'old', 'new', 'snapshot', 'others'}
    assert release.ask('verify') == release.ask('end') == release.ask('check') == 'OK'
    assert release.ask('verify', SESSION) == 'CHANGES_LIST ' + SESSION


@pytest.mark.parametrize('name,ends', [
    (SESSION, {OCI: 'r5', SL: 'r5'}), (POLICY, {OCI: 'r5', SL: 'r5'}), (MORNING_FILE, {SL: 'r5'}), (SEVENTH_FILE, {})])
def test_a_changed_rule_file_has_to_be_named_and_ends_what_depends_on_it(release, name, ends):
    before = {p: p.read_bytes() for p in release.world.root.parent.glob('prism-live-*/*') if p.is_file()}
    release.change(name)
    code = 'PROTECTED_POLICY_CHANGED ' if name == POLICY else 'RULES_CHANGED '
    said = ' '.join(f'{ticker}:{policy}' for ticker, policy in ends.items()) or 'OK'
    for action in ('check', 'begin'):
        assert release.ask(action) == code + name
        assert not release.world.proof.exists()
    assert release.ask('check', name) == release.ask('begin', name) == said
    proof = release.proof()
    assert proof['changes'] == [name] and proof.get('ends', {}) == ends and ('ends' in proof) == bool(ends)
    for action in ('check', 'verify', 'end'):
        assert release.ask(action, name) == said
        assert release.ask(action) == code + name
        assert release.ask(action, name, POLICY if name != POLICY else SESSION).startswith('CHANGES_LIST ')
    assert before == {p: p.read_bytes() for p in before}        # it writes nothing but its proof


def test_the_names_have_to_be_exact(release):
    release.change(SESSION, MORNING_FILE, POLICY)
    assert release.ask('begin', POLICY, SESSION) == 'RULES_CHANGED ' + MORNING_FILE
    assert release.ask('begin', MORNING_FILE) == f'PROTECTED_POLICY_CHANGED {POLICY} {SESSION}'
    assert release.ask('begin', POLICY, SESSION, MORNING_FILE, SIXTH_FILE) == 'CHANGES_LIST ' + SIXTH_FILE
    for unknown in ('notes.txt', 'rule:share', 'rule:revision', 'rule:', ' ' + SESSION, '', '../' + SESSION):
        assert release.ask('begin', POLICY, SESSION, MORNING_FILE, unknown) == 'CHANGES_LIST'
    assert release.ask('begin', MORNING_FILE, POLICY, SESSION, SESSION) == f'{OCI}:r5 {SL}:r5'
    assert release.proof()['changes'] == sorted([POLICY, SESSION, MORNING_FILE])


def test_a_rule_file_that_is_gone_always_blocks(release):
    release.change(gone=[SEVENTH_FILE])
    assert release.ask('begin') == release.ask('begin', SEVENTH_FILE) == 'RULES_CHANGED ' + SEVENTH_FILE
    release.change(gone=[POLICY])
    assert release.ask('begin', POLICY) == 'GIT_CHECK'


def test_the_file_of_a_new_policy_is_not_a_change(release):
    release.change(gone=[SEVENTH_FILE])
    release.old = release.new
    (release.repo / SEVENTH_FILE).write_text('# new policy')
    release.change('notes.txt')
    assert release.ask('begin', SEVENTH_FILE) == 'CHANGES_LIST ' + SEVENTH_FILE
    assert release.ask('begin') == 'OK'


def test_a_newly_bound_file_alone_does_not_end_an_approval(release, monkeypatch):
    from tools import swing_live_approval as approval
    real, name = approval.sources, 'tools/new_rules.py'
    (release.repo / name).write_text('# new')
    release.change('notes.txt')
    monkeypatch.setattr(approval, 'sources', lambda *of: (*real(*of), name))
    assert release.ask('begin') == 'RULES_CHANGED ' + name
    release.change(SESSION)
    assert release.ask('begin', SESSION) == f'{OCI}:r5 {SL}:r5'
    release.world.proof.unlink()
    monkeypatch.setattr(approval, 'sources', lambda *of: (*real(*of), 'plain.txt'))
    assert release.ask('begin', SESSION) == 'STANDING_OLD'      # it was there before, but not bound


def test_a_changed_rule_has_to_be_named(release, monkeypatch):
    from tools import swing_live_approval as approval
    assert release.ask('begin', 'rule:funding') == 'CHANGES_LIST rule:funding'
    monkeypatch.setattr(approval, 'FUNDING', 'another way to count')
    assert release.ask('begin') == release.ask('begin', 'rule:noBuyDates') == 'RULES_CHANGED rule:funding'
    assert release.ask('begin', 'rule:funding', 'rule:totalLoss') == 'CHANGES_LIST rule:totalLoss'
    assert release.ask('begin', 'rule:funding') == f'{OCI}:r5'
    assert release.proof()['changes'] == ['rule:funding'] and release.proof()['ends'] == {OCI: 'r5'}
    assert release.ask('verify') == 'RULES_CHANGED rule:funding'
    assert release.ask('end', 'rule:funding') == f'{OCI}:r5'


@pytest.mark.parametrize('key,before', [('dayLoss', 4), ('totalLoss', 9), ('emergency', 8)])
def test_every_other_rule_can_be_named(release, key, before):
    edited(release.world, SL, **{key: before})
    if key != 'emergency':      # the width is an option of the approval, so without a name its own one is taken
        assert release.ask('begin') == 'RULES_CHANGED rule:' + key
    assert release.ask('begin', 'rule:' + key) == f'{SL}:r5'


def test_new_days_without_buys(release, monkeypatch):
    from tools import swing_live_symbols as symbols
    from tools.swing_live_policy import Config
    assert release.ask('begin', 'rule:noBuyDates') == 'CHANGES_LIST rule:noBuyDates'
    monkeypatch.setattr(symbols, 'own_days', lambda ticker: {'2027-03-02'} if ticker == SL else set())
    assert release.ask('begin') == 'STANDING_DATES'
    assert release.ask('check', 'rule:noBuyDates') == f'{SL}:r5'
    monkeypatch.setattr(Config, 'no_buy_dates', ('2027-03-03', *Config.no_buy_dates))
    assert release.ask('begin') == 'STANDING_DATES'
    assert release.ask('begin', 'rule:noBuyDates') == f'{OCI}:r5 {SL}:r5'


def test_an_approval_that_did_not_fit_the_old_version_either_blocks(release):
    release.change(SESSION)
    edited(release.world, OCI, revision='0'*64)
    assert release.ask('begin', SESSION) == 'STANDING_OLD'
    assert not release.world.proof.exists()


@pytest.mark.parametrize('damage,said', [
    (dict(rules=None), 'STANDING'), (dict(version=2), 'UNKNOWN'), (dict(binding='x'), 'STANDING_BINDING'), (dict(at=None), 'UNKNOWN'),
    (dict(at='2027-06-01T18:00:00+09:00'), 'UNKNOWN'), ('extra', 'UNKNOWN'), ('ticker', 'UNKNOWN'), ('share', 'UNKNOWN'),
    ('open', 'UNKNOWN'), ('width', 'STANDING_STOP')])
@pytest.mark.parametrize('ticker', [OCI, SL])
def test_a_damaged_approval_blocks_also_with_names(release, ticker, damage, said):
    release.change(SESSION)
    path = release.world.cfg(ticker).root / 'standing-r5.json'
    changed = dict(extra=dict(source='x'), ticker=dict(ticker='005930'), share=dict(share=100), width=dict(emergency=30))
    if damage == 'open':
        path.chmod(0o644)
    elif isinstance(damage, str):
        edited(release.world, ticker, **changed[damage])
    else:
        private_file(path, json.dumps({**json.loads(path.read_text()), **damage}))
    assert release.ask('begin', SESSION) == said and not release.world.proof.exists()


def test_an_approval_that_ends_keeps_all_checks_of_its_account(release):
    release.change(SESSION)
    release.world.held[SL] += 1
    assert release.ask('begin', SESSION) == 'POSITION_MISMATCH'
    release.world.held[SL] -= 1
    for ticker in (OCI, SL):
        path = release.world.cfg(ticker).root / 'standing-r5.json'
        before = path.read_text()
        private_file(path, json.dumps(dict(json.loads(before), binding='0'*64)))
        assert release.ask('begin', SESSION) == 'ACCOUNT_BINDING'
        private_file(path, before)
    assert release.ask('begin', SESSION) == f'{OCI}:r5 {SL}:r5'


@pytest.mark.parametrize('how', ['taken back', 'limit', 'emergency stop'])
@pytest.mark.parametrize('shares', [False, True])
def test_a_release_while_oci_has_no_approval(release, how, shares):
    from tools.swing_live_approval import invalidate
    world = release.world
    if shares:
        held_by_oci(world)
    if how == 'taken back':
        world.end(OCI)
    elif how == 'limit':
        invalidate(world.root, world.now, 'TOTAL_LOSS')
    else:
        (world.root / 'KILL').touch()
    assert release.ask('check') == release.ask('begin') == release.ask('verify') == release.ask('end') == 'OK'
    assert set(release.proof()) == {'version', 'old', 'new', 'snapshot', 'others'}
    world.proof.unlink()
    world.averages.setdefault(OCI, 1000)
    world.held[OCI] += 1
    assert release.ask('begin') == 'POSITION_MISMATCH'
    world.held[OCI] -= 1
    world.add(ticker='005930', side='02', qty=1, limit=1000, rest=1)
    assert release.ask('begin') == 'BROKER_CHANGED_OR_OPEN'
    world.orders.pop()
    key = world.root / 'account.key'
    before = key.read_bytes()
    key.write_bytes(bytes(32))
    assert release.ask('begin') == 'ACCOUNT_BINDING'
    key.write_bytes(before)
    if shares and how != 'emergency stop':      # that one ends the second approval too
        release.change(SESSION)
        assert release.ask('begin', SESSION) == f'{SL}:r5'      # the one of OCI has ended before


def test_an_approval_ended_in_its_own_second_is_not_in_force(release):
    record = json.loads((release.world.root / 'standing-r5.json').read_text())
    private_file(release.world.root / 'revoked.json', json.dumps(dict(at=record['at'], reason='KILL_SWITCH')))
    assert release.ask('begin') == 'OK'
    release.change(SESSION)
    assert release.ask('check', SESSION) == 'PROOF_MISMATCH'
    release.world.proof.unlink()
    assert release.ask('check', SESSION) == f'{SL}:r5'


def test_a_named_change_ends_no_approval_that_is_not_in_force(release):
    release.world.end(OCI)
    release.world.end(SL)
    release.change(SESSION)
    assert release.ask('begin') == 'RULES_CHANGED ' + SESSION
    assert release.ask('begin', SESSION) == 'OK'
    assert release.proof()['changes'] == [SESSION] and 'ends' not in release.proof()
    assert release.ask('verify', SESSION) == release.ask('end', SESSION) == 'OK'


@pytest.mark.parametrize('damage', ['halt', 'torn', 'open order', 'no session'])
def test_without_an_approval_the_records_of_oci_still_block(release, damage):
    world = release.world
    held_by_oci(world)
    world.end(OCI)
    folder = world.root / '2026-12-24'
    if damage == 'halt':
        world.book(OCI).log('halt', reason='MISMATCH')
    elif damage == 'torn':
        with (folder / 'events.jsonl').open('a') as f:
            f.write('{"type":')
    elif damage == 'open order':
        world.book(OCI).log('intent', id='late', side='buy', stage=2, limit=1000, qty=1, reason='ENTRY', plan=1)
    else:
        for path in world.root.glob('2026-*'):
            shutil.rmtree(path)
    assert release.ask('begin') in ('HOLDING_UNRESOLVED', 'UNMATCHED_HOLDING', 'UNKNOWN') and not world.proof.exists()
    assert release.ask('check') == 'OK'     # only begin looks at the shares


@pytest.mark.parametrize('now,changed,said', [
    (BEFORE_OPEN, True, 'APPROVAL_TIME'), (BEFORE_OPEN, False, 'OK'), (moment('2026-12-24T00:00:00'), True, 'APPROVAL_TIME'),
    (moment('2026-12-23T23:59:00'), True, f'{OCI}:r5 {SL}:r5'), (NOON, True, f'{OCI}:r5 {SL}:r5'),
    (moment('2026-12-25T07:30:00'), True, f'{OCI}:r5 {SL}:r5'), (moment('2026-12-24T12:00:00'), True, 'MARKET_OR_RELEASE_WINDOW')])
def test_approvals_do_not_end_in_the_morning_of_a_trading_day(release, now, changed, said):
    names = [SESSION] if changed else []
    release.change(*names or ['notes.txt'])
    release.world.now, logins = now, release.world.logins
    assert release.ask('begin', *names) == said
    assert release.world.logins == logins + release.world.proof.exists()     # nothing is asked in vain
    assert release.world.proof.exists() == (said not in ('APPROVAL_TIME', 'MARKET_OR_RELEASE_WINDOW'))


def test_midnight_during_the_inquiries(release, monkeypatch):
    release.change(SESSION)
    release.world.now = moment('2026-12-23T23:59:59')
    release.meanwhile(monkeypatch, lambda: setattr(release.world, 'now', moment('2026-12-24T00:00:01')))
    assert release.ask('begin', SESSION) == 'APPROVAL_TIME' and not release.world.proof.exists()
    release.world.now = moment('2026-12-23T23:59:00')
    assert release.ask('begin', SESSION) == f'{OCI}:r5 {SL}:r5'
    release.world.now = moment('2026-12-24T00:10:00')       # what has begun may be finished
    assert release.ask('verify', SESSION) == release.ask('end', SESSION) == f'{OCI}:r5 {SL}:r5'


@pytest.mark.parametrize('ticker', [OCI, SL])
@pytest.mark.parametrize('what', ['taken back', 'approved again', 'record'])
def test_nothing_may_change_during_the_inquiries(release, monkeypatch, ticker, what):
    world = release.world
    if what == 'approved again':
        world.end(ticker)
        world.now = moment('2026-12-23T18:05:00')
    release.change(SESSION)
    release.meanwhile(monkeypatch, {
        'taken back': lambda: world.end(ticker), 'record': lambda: (world.cfg(ticker).root / '2026-12-24').mkdir(),
        'approved again': lambda: world.approve(ticker, 35)}[what])
    assert release.ask('begin', SESSION) == 'STATE_CHANGED' and not world.proof.exists()


def test_the_approvals_that_end_must_stay_the_same_until_the_end(release):
    world, said = release.world, f'{OCI}:r5 {SL}:r5'
    release.change(SESSION)
    assert release.ask('begin', SESSION) == said
    good = world.proof.read_text()
    for wrong in (dict(ends={OCI: 'r5'}), dict(ends={OCI: 'r7', SL: 'r5'}), dict(changes=[])):
        private_file(world.proof, json.dumps({**json.loads(good), **wrong}))
        assert release.ask('verify', SESSION) == release.ask('end', SESSION) == release.ask('check', SESSION) == 'PROOF_MISMATCH'
    private_file(world.proof, good)
    assert release.ask('verify', SESSION) == said
    world.end(SL)
    assert release.ask('verify', SESSION) == 'PROOF_MISMATCH'


def test_an_unread_list_of_files_is_an_error_and_not_a_missing_file(release):
    release.old = 'c'*40
    assert release.ask('begin', SESSION) == 'GIT_CHECK'


@pytest.mark.skipif(not shutil.which('bash'), reason='bash')
def test_the_wave_hands_over_the_names_of_changed_rules(tmp_path):
    repo, migration, _, wave, sha = wave_fixture(tmp_path)
    adapter.integrate(wave, 6, repo, migration, tmp_path / 'guard-ops-source.py')
    runner, log = tmp_path / 'runner', tmp_path / 'calls'
    runner.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$CALLS"\n')
    runner.chmod(0o700)
    env = dict(os.environ, first=str(tmp_path), runner=str(runner), st=str(tmp_path / 'state'), proof=str(tmp_path / 'proof'),
               old='a'*40, sha=sha, prod=str(tmp_path / 'prod'), CALLS=str(log))

    def call():
        log.unlink(missing_ok=True)
        done = subprocess.run(['bash', '-c', 'set -euo pipefail; source "$1"; offline_verify || exit 1', '_', str(wave / 'env.sh')], env=env,
                              capture_output=True)
        return log.read_text().splitlines() if not done.returncode else None
    plain, names = call(), wave / 'rule-changes'
    assert plain[-2:] == ['--production', env['prod']] and '--changes' not in plain
    for text in ('', '\n'):
        names.write_text(text)
        assert call() == plain
    names.write_text(f'{SESSION},rule:noBuyDates\n')
    assert call() == [*plain, '--changes', f'{SESSION},rule:noBuyDates']
    names.write_text(f'{SESSION} *')        # stays one word, and the guard does not know it
    assert call() == [*plain, '--changes', f'{SESSION} *']
    names.unlink()
    names.mkdir()
    assert call() is None
