"""tools.offsite_backup with small stores. The second disk is a folder."""
from datetime import datetime, timedelta
import gzip
import os
import sqlite3

import pytest

from mi_service.store import KST
from tools import offsite_backup as o, watchlist as w

EVENING = datetime(2026, 12, 24, 17, 0, tzinfo=KST)


@pytest.fixture
def place(tmp_path, monkeypatch):
    """(watchlist folder with one verified set, target folder on the other disk)"""
    home, disk = tmp_path/'state/prism-watchlist', tmp_path/'disk'
    research = tmp_path/'state/prism-minute-archive-research/market'
    for folder in (home/'backups', research, disk):
        folder.mkdir(parents=True)
    for file in (home/'db', research/'mi.sqlite3'):
        with sqlite3.connect(file) as db:
            db.execute('CREATE TABLE bars(id)')
            db.executemany('INSERT INTO bars VALUES(?)', [(i,) for i in range(500)])
    monkeypatch.setattr(o, 'other_disk', lambda target, home: disk)
    daily(home, '20261224-163002')
    return home, disk/'PRISM/db1'


def daily(home, name):
    folder = home/'backups'/name
    folder.mkdir()
    for file in w.BACKUP_FILES:
        (folder/file).write_bytes((home/'db').read_bytes() if file.endswith('.sqlite') else file.encode())
    w.save(folder/'manifest.json', {f.name: w.checksum(f) for f in folder.iterdir()})
    assert w.verified_backup(folder)
    return folder


def files(folder):
    return {f.name for f in folder.iterdir()}


def test_every_file_of_the_daily_set_is_either_shared_or_kept_private():
    assert w.BACKUP_FILES | w.LATER_FILES == o.SHARED | {'ledger.tar.gz'}


def test_copy_holds_the_same_bytes_and_no_account_records(place, tmp_path, capsys):
    home, target = place
    assert o.copy(target, home=home, at=EVENING) == 0 and not target.exists()        # Without --apply nothing is written.
    assert o.copy(target, apply=True, home=home, at=EVENING) == 0
    out = target/'20261224-163002'
    assert files(target) == {out.name}
    assert files(out) == {'prices.sqlite.gz', 'legacy.sqlite.gz', 'reference.sqlite.gz', 'flows.sqlite.gz',
                          'minutes.sqlite.gz', 'research.sqlite.gz', 'records.tar.gz', 'manifest.json'}
    source = home/'backups'/out.name
    assert gzip.open(out/'minutes.sqlite.gz').read() == (source/'minutes.sqlite').read_bytes()
    assert (out/'records.tar.gz').read_bytes() == (source/'records.tar.gz').read_bytes()
    (tmp_path/'back').write_bytes(gzip.open(out/'research.sqlite.gz').read())
    with sqlite3.connect(tmp_path/'back') as db:
        assert db.execute('SELECT count(*) FROM bars').fetchone() == (500,)
    assert files(home/'backups') == {out.name}                                       # No snapshot is left behind.
    capsys.readouterr()
    assert o.copy(target, apply=True, home=home, at=EVENING) == 0
    assert capsys.readouterr().out == 'ALREADY_COPIED 20261224-163002\n'


def test_the_ledger_of_another_stock_stays_at_home_too(place):
    home, target = place
    folder = home/'backups/20261224-163002'
    (folder/'ledger-005850.tar.gz').write_bytes(b'orders')
    (folder/'manifest.json').unlink()
    w.save(folder/'manifest.json', {f.name: w.checksum(f) for f in folder.iterdir()})
    assert w.verified_backup(folder) and o.copy(target, apply=True, home=home, at=EVENING) == 0
    assert not [name for name in files(target/folder.name) if 'ledger' in name]


def test_a_copy_that_differs_is_not_published_and_the_next_run_recovers(place, monkeypatch):
    home, target = place
    with monkeypatch.context() as m:
        m.setattr(o, 'unpacked', lambda file, name: 'other')
        with pytest.raises(o.Refused, match='COPY_DIFFERS'):
            o.copy(target, apply=True, home=home, at=EVENING)
    assert files(target) == {'.partial-20261224-163002'}
    assert o.copy(target, apply=True, home=home, at=EVENING) == 0
    assert files(target) == {'20261224-163002'}


def test_refusals_write_nothing(place):
    home, target = place
    with pytest.raises(o.Refused, match='MARKET_HOURS'):
        o.copy(target, apply=True, home=home, at=EVENING.replace(hour=9))
    (home/'backups/20261224-163002/minutes.sqlite').write_bytes(b'broken')
    with pytest.raises(o.Refused, match='NO_VERIFIED_BACKUP'):
        o.copy(target, apply=True, home=home, at=EVENING)
    assert not target.exists()


def test_a_folder_on_the_same_disk_is_refused(tmp_path):
    with pytest.raises(o.Refused, match='SAME_DISK'):
        o.other_disk(tmp_path/'not/mounted', tmp_path)


def test_keeps_seven_sets_and_the_last_of_each_week():
    days = [(datetime(2026, 12, 24)-timedelta(days=i)).strftime('%Y%m%d-163000') for i in range(25)]
    left = sorted(set(days)-set(o.expired(days)), reverse=True)
    assert [x[4:8] for x in left] == ['1224', '1223', '1222', '1221', '1220', '1219', '1218', '1213', '1206']
    assert o.expired(left) == []


def test_only_own_complete_copies_are_removed(place):
    home, target = place
    target.mkdir(parents=True)
    for i in range(1, 9):
        day = target/f'202611{i+8:02}-163000'
        day.mkdir()
        (day/'prices.sqlite.gz').write_bytes(b'x')
        w.save(day/'manifest.json', dict(version=1, files={'prices.sqlite': dict(file='prices.sqlite.gz', sha256='-', size=1)}))
    (target/'20261110-163000/note.txt').write_text('mine')                           # Changed by a person.
    (target/'family photos').mkdir()
    assert o.copy(target, apply=True, home=home, at=EVENING) == 0
    left = files(target)
    assert {'20261224-163002', '20261110-163000', 'family photos', '20261116-163000', '20261115-163000'} <= left
    assert '20261109-163000' not in left and len(left) == 9


def test_market_hours_are_not_a_failure(monkeypatch, capsys):
    def refuse(*args, **kwargs):
        raise o.Refused(reason)
    monkeypatch.setattr(o, 'copy', refuse)
    for reason, code in (('MARKET_HOURS', 0), ('SAME_DISK', 1)):
        mask = os.umask(0o077)
        try:
            assert o.main(['--to', '/mnt/d/PRISM/db1', '--apply']) == code
        finally:
            os.umask(mask)


def test_a_failed_copy_is_tried_again_three_times_in_two_hours_at_most():
    unit, service = (o.Path(o.__file__).with_name('prism-offsite-backup.service').read_text().split('[Service]'))
    assert 'StartLimitIntervalSec=2h\nStartLimitBurst=3\n' in unit
    assert 'Restart=on-failure\nRestartSec=20min\n' in service
