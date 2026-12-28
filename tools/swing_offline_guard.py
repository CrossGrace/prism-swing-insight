"""Read-only checks for a Swing release while a standing approval is in force.

The operator must explicitly run begin at the production switch. No order,
approval, service or configuration writes are available here. Only a private
proof file outside the live state tree is created.
"""
import argparse
from contextlib import redirect_stderr, redirect_stdout
from datetime import date, datetime, time, timedelta
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from zoneinfo import ZoneInfo

KST = ZoneInfo('Asia/Seoul')
REPO = Path(__file__).resolve().parents[1]
PROTECTED = ('tools/swing_live_policy.py', 'tools/oci_r4.mjs',
             'tools/point_b_agentic.mjs', 'server/handlers/live-policy.mjs')
SHA = re.compile(r'[0-9a-f]{40}')
DAY = re.compile(r'\d{4}-\d{2}-\d{2}')


class GuardError(Exception):
    """A public reason code without private data."""


def require(ok, code):
    if not ok:
        raise GuardError(code)


def git(repo, *args):
    try:
        result = subprocess.run(['git', '-C', str(repo), *args], capture_output=True,
                                text=True, timeout=15, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise GuardError('GIT_UNAVAILABLE') from None
    require(result.returncode == 0, 'GIT_CHECK')
    return result.stdout.strip()


def revision(old, new, repo=REPO):
    require(SHA.fullmatch(old or '') and SHA.fullmatch(new or '') and old != new, 'SHA')
    require(git(repo, 'rev-parse', 'HEAD') == new, 'CANDIDATE_HEAD')
    require(not git(repo, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching'), 'CANDIDATE_DIRTY')
    git(repo, 'merge-base', '--is-ancestor', old, new)
    # Comparing blob IDs also rejects deletion of a protected file.
    for name in PROTECTED:
        require(git(repo, 'rev-parse', '--verify', f'{old}:{name}') ==
                git(repo, 'rev-parse', '--verify', f'{new}:{name}'), 'PROTECTED_POLICY_CHANGED')


def service_state(unit):
    try:
        result = subprocess.run(
            ['systemctl', '--user', 'show', unit, '-p', 'LoadState', '-p', 'ActiveState',
             '-p', 'UnitFileState', '-p', 'WorkingDirectory', '-p', 'ExecStart'],
            capture_output=True, text=True, timeout=10, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise GuardError('SYSTEMD_UNAVAILABLE') from None
    require(result.returncode == 0, 'SYSTEMD_QUERY')
    values = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
    require(values.get('LoadState') == 'loaded' and 'ActiveState' in values, 'SYSTEMD_UNKNOWN')
    return values


def stopped_services(states=service_state):
    for unit in ('prism-oci-live.service', 'prism-oci-practice.service'):
        require(states(unit).get('ActiveState') == 'inactive', 'EXECUTOR_NOT_STOPPED')


def timer_services(states=service_state):
    live = states('prism-oci-live.timer')
    practice = states('prism-oci-practice.timer')
    require(live.get('ActiveState') == 'active' and live.get('UnitFileState') == 'enabled',
            'LIVE_TIMER')
    require(practice.get('ActiveState') == 'inactive' and practice.get('UnitFileState') == 'disabled',
            'PRACTICE_TIMER')


def completed_services(production, new, states=service_state):
    timer_services(states)
    executor = states('prism-oci-live.service')
    require(executor.get('WorkingDirectory') == str(production)
            and new in executor.get('ExecStart', ''), 'LIVE_VERSION_PIN')
    require(git(production, 'rev-parse', 'HEAD') == new and
            not git(production, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching'),
            'PRODUCTION_HEAD_OR_DIRTY')


def deployment_time(now, calendar):
    require(now.tzinfo is not None, 'CLOCK')
    now = now.astimezone(KST)
    # calendar_info raises if the calendar does not cover this date.
    _, session, _ = calendar(now)
    if session is None:
        return
    require(session['date'] == now.date().isoformat(), 'CALENDAR')
    opened = datetime.combine(now.date(), time.fromisoformat(session['open']), KST)
    closed = datetime.combine(now.date(), time.fromisoformat(session['close']), KST)
    require(opened < closed, 'CALENDAR')
    # The release window starts 15 minutes after the regular close, never
    # before 15:45, and ends at 08:00 on the next trading day.
    morning_end = datetime.combine(now.date(), time(8), KST)
    evening_start = max(closed + timedelta(minutes=15),
                        datetime.combine(now.date(), time(15, 45), KST))
    require(now < morning_end or now >= evening_start, 'MARKET_OR_RELEASE_WINDOW')


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def file_digest(path):
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode), 'UNSAFE_RECORD')
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as stream:
            require(_identity(os.fstat(stream.fileno())) == _identity(before), 'RECORD_CHANGED')
            digest = hashlib.sha256()
            for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(chunk)
            require(_identity(os.fstat(stream.fileno())) == _identity(before), 'RECORD_CHANGED')
        require(_identity(path.lstat()) == _identity(before), 'RECORD_CHANGED')
        return digest.hexdigest()
    except OSError:
        raise GuardError('RECORD_UNREADABLE') from None


def _tree(path, base, rows):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode), 'UNSAFE_RECORD')
    rows.append((str(path.relative_to(base)), 'directory'))
    for child in sorted(path.iterdir()):
        entry = child.lstat()
        if stat.S_ISDIR(entry.st_mode):
            _tree(child, base, rows)
        else:
            rows.append((str(child.relative_to(base)), file_digest(child)))
    require(_identity(path.lstat()) == _identity(info), 'RECORD_CHANGED')


def snapshot(root, main=True):
    """Hash the standing approvals and all dated record names and bytes. Only OCI (`main`) has an approval of R4."""
    require(root.is_absolute() and root.resolve() == root and root.is_dir(), 'STATE_ROOT')
    if main:
        standing = root / 'standing.json'
        info = standing.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                and not info.st_mode & 0o077, 'STANDING_PERMISSIONS')
        approval = file_digest(standing)
    rows = [(name, file_digest(root / f'{name}.json')) for name in ('standing-r5', 'standing-r6', 'standing-r7')
            if os.path.lexists(root / f'{name}.json')]
    for child in sorted(root.iterdir()):
        if DAY.fullmatch(child.name):
            try:
                require(date.fromisoformat(child.name).isoformat() == child.name, 'RECORD_DATE')
            except ValueError:
                raise GuardError('RECORD_DATE') from None
            _tree(child, root, rows)
    encoded = json.dumps(rows, separators=(',', ':'), ensure_ascii=True).encode()
    return dict(**(dict(standing=approval) if main else {}), daily=hashlib.sha256(encoded).hexdigest())


def proof_path(path, root, repo=REPO, production=None):
    require(path.is_absolute() and path.parent.resolve() == path.parent, 'PROOF_PATH')
    require(not path.is_relative_to(root) and not path.is_relative_to(repo) and
            (production is None or not path.is_relative_to(production)), 'PROOF_LOCATION')
    info = path.parent.stat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            'PROOF_PERMISSIONS')
    return path


def save_proof(path, data):
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as stream:
            json.dump(data, stream, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
    except OSError:
        raise GuardError('PROOF_WRITE') from None


def read_proof(path, limit=4096):
    try:
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and
                not info.st_mode & 0o077 and info.st_size <= limit, 'PROOF_PERMISSIONS')
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd) as stream:
            require(_identity(os.fstat(stream.fileno())) == _identity(info), 'PROOF_CHANGED')
            return json.load(stream)
    except (OSError, ValueError):
        raise GuardError('PROOF_READ') from None


def validate_proof(path, root, old, new, others=()):
    data = read_proof(path)
    require(isinstance(data, dict) and data.get('version') == 1 and data.get('old') == old
            and data.get('new') == new and data.get('snapshot') == snapshot(root)
            and data.get('others', {}) == snapshots(others), 'PROOF_MISMATCH')


def static_check(root, old, new, now):
    # Imports are deliberately confined to execution. Importing the module is
    # safe in tests and cannot contact the broker or read live state.
    from tools.swing_health import calendar_info

    revision(old, new)
    deployment_time(now, calendar_info)
    stopped_services()
    return approved(root, now)


def approved(root, now, ticker=None):
    """The config and the valid standing approval of the stock in this folder. `ticker` is None for OCI."""
    from tools.swing_live_approval import STANDING, private, standing
    from tools.swing_live_executor import standing_policy
    from tools.swing_live_ledger import control
    from tools.swing_live_policy import Config
    from tools.swing_live_symbols import NAMES, own_days
    # Reconstruct only the explicitly supported approval options. The existing
    # standing() validator still checks every rule, source revision and revocation.
    policy = standing_policy(root, lambda: now)
    path = root / STANDING[policy]
    private(path)
    record = control(path)
    require(isinstance(record, dict) and isinstance(record.get('rules'), dict), 'STANDING')
    dates = record['rules'].get('noBuyDates')
    width = record['rules'].get('emergency')
    require(isinstance(dates, list) and all(isinstance(d, str) and
            date.fromisoformat(d).isoformat() == d for d in dates) and
            dates == sorted(set(dates)) and set(Config.no_buy_dates) <= set(dates)
            and (not ticker or own_days(ticker) <= set(dates)), 'STANDING_DATES')
    require(width is None or type(width) in (int, float) and 0 < width < 30, 'STANDING_STOP')
    cfg = Config(root=root, policy=policy, no_buy_dates=tuple(dates), emergency_stop_pct=width,
                 **(dict(ticker=ticker, name=NAMES[ticker]) if ticker else {}))
    consent = standing(cfg, now)
    require(isinstance(consent.get('binding'), str) and
            re.fullmatch(r'[a-f0-9]{64}', consent['binding']), 'STANDING_BINDING')
    return cfg, consent


def other_stocks(root, now):
    """(config, approval) of every other live stock that is approved or holds shares. The approval is None without one.

    An approval that was ended needs no version. One that does not fit this version blocks, as that of OCI does.
    Days without buying that this version no longer has do not block, see approved(). They still end the approval.
    """
    from tools.swing_live_approval import STANDING, active_since, killed
    from tools.swing_live_executor import standing_policy
    from tools.swing_live_ledger import control, exposed
    from tools.swing_live_symbols import given, taking_part

    found = []
    for cfg in taking_part(root, lambda: now)[1:]:
        ended = killed(cfg.root) or not given(cfg.root)
        if not ended:
            at = control(cfg.root / STANDING[standing_policy(cfg.root, lambda: now)])['at']
            revoked = control(cfg.root / 'revoked.json')
            ended = bool(revoked) and datetime.fromisoformat(revoked['at']) >= datetime.fromisoformat(at)
            if not ended:
                active_since(cfg.root, now, at)
        if not ended:
            found.append(approved(cfg.root, now, cfg.ticker))
        elif exposed(cfg.root, now.astimezone(KST).date().isoformat(), lambda: now):
            found.append((cfg, None))
    return found


def snapshots(others):
    return {cfg.ticker: snapshot(cfg.root, main=False) for cfg, _ in others}


def session_binding(root, record, clock):
    """The account in which the shares were bought."""
    from tools.swing_live_ledger import LIVE, Ledger
    from tools.swing_live_r6 import book as book_of
    require(record is not None, 'UNMATCHED_HOLDING')
    return Ledger(root / record['date'], book_of(LIVE, record['policy']), clock).state.session['binding']


def broker_check(cfg, consent, now, login=None):
    """One read-only broker session, with repeated balance and pending checks.

    `login` is that of OCI, for another stock.
    """
    from tools import swing_health as h
    from tools.swing_live_executor import binding
    from tools.swing_live_ledger import exposed
    from tools.swing_preflight import KisReader, last_live, reconcile

    day = now.astimezone(KST).date().isoformat()
    record = last_live(cfg.root, day)
    exposure = exposed(cfg.root, day, lambda: now)
    # Shares without an approval are managed by the policy that bought them.
    account = consent['binding'] if consent else session_binding(cfg.root, record, lambda: now)
    carried = carried_position(cfg.root, record, exposure, cfg.policy if consent else record['policy'], lambda: now)
    # Its transport permits only inquiries and OAuth.
    reader = login.other(cfg.ticker) if login else KisReader()
    require(binding(cfg.root, reader) == account, 'ACCOUNT_BINDING')

    def pending():
        rows = reader.ask(h.kis, reader.client, 'trading/inquire-psbl-rvsecncl', 'TTTC0084R',
                          dict(**reader.ids, INQR_DVSN_1='1', INQR_DVSN_2='0',
                               CTX_AREA_FK100='', CTX_AREA_NK100=''))['output']
        require(isinstance(rows, list), 'BROKER_ORDERS_UNKNOWN')
        return sum(h.number(row['psbl_qty']) > 0 for row in rows)

    observe_account(reader, pending, h.inquiry_ids, reconcile, record, carried, day)
    return reader


def carried_position(root, record, exposure, policy, clock):
    """The one position the next session will take over, or None when the account should be flat.

    The status file was written by the running version. The ledger is replayed by this
    version, so equal values show that the new code continues the same position.
    """
    position = record['position'] if record else None
    if position is None:
        require(not exposure, 'UNMATCHED_HOLDING')
        return None
    from tools.swing_live_ledger import LIVE, Ledger
    from tools.swing_live_r6 import book as book_of

    book = book_of(LIVE, policy)       # R6 and R7 continue a position of R5
    require(record['mode'] == LIVE and book_of(LIVE, record['policy']) == book and exposure == [book], 'UNMATCHED_HOLDING')
    ledger = Ledger(root / record['date'], book, clock)
    state = ledger.state
    require(state.session and state.position and not (ledger.torn or state.halt or state.open() or state.unresolved),
            'HOLDING_UNRESOLVED')
    kept = state.position
    require(type(kept['qty']) is int and kept['qty'] > 0 and
            all(kept[name] == position[name] for name in ('qty', 'stage')) and
            abs(kept['avg'] - position['avg']) <= 1e-6 * kept['avg'], 'HOLDING_REPLAY')
    return kept


def observe_account(reader, pending, account_ids, reconcile, record, carried, day):
    """Reject changing snapshots, any open order and a holding the records do not explain."""
    first = pending()
    holding = reader.holding()
    open_count = reader.open_orders(day)
    last = pending()
    second_holding = reader.holding()
    require(account_ids() == reader.ids and first == last == open_count == 0
            and holding == second_holding, 'BROKER_CHANGED_OR_OPEN')
    ok, _ = reconcile(holding, open_count, record, day)
    require(ok is True, 'POSITION_MISMATCH')
    require(holding[0] == (carried['qty'] if carried else 0), 'UNMATCHED_HOLDING')


def run(action, root, old, new, proof, production):
    require(production.is_absolute() and production.resolve() == production, 'PRODUCTION_PATH')
    proof_path(proof, root, production=production)
    now = datetime.now(KST)
    cfg, consent = static_check(root, old, new, now)
    others = other_stocks(root, now)
    require(not any(proof.is_relative_to(other.root) for other, _ in others), 'PROOF_LOCATION')
    if action == 'begin':
        timer_services()
        require(not os.path.lexists(proof), 'PROOF_EXISTS')
        before, beside = snapshot(root), snapshots(others)
        login = broker_check(cfg, consent, now)
        for other, given in others:
            broker_check(other, given, now, login)
        # Recheck the clock, approval, executor and records after inquiries.
        _, current = static_check(root, old, new, datetime.now(KST))
        again = other_stocks(root, datetime.now(KST))
        require(consent == current and before == snapshot(root) and beside == snapshots(again)
                and [given for _, given in others] == [given for _, given in again], 'STATE_CHANGED')
        save_proof(proof, dict(version=1, old=old, new=new, snapshot=before, **(dict(others=beside) if beside else {})))
    elif action == 'check':
        if os.path.lexists(proof):
            validate_proof(proof, root, old, new, others)
    elif action in ('verify', 'end'):
        validate_proof(proof, root, old, new, others)
        if action == 'end':
            completed_services(production, new)
    else:
        raise GuardError('ACTION')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('check', 'begin', 'verify', 'end'))
    for name in ('root', 'proof', 'production'):
        parser.add_argument('--' + name, type=Path, required=True)
    parser.add_argument('--old', required=True)
    parser.add_argument('--new', required=True)
    args = parser.parse_args(argv)
    try:
        # Broker or library diagnostics must never expose private values.
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            run(args.action, args.root, args.old, args.new, args.proof, args.production)
    except GuardError as exc:
        print('SWING_GUARD_BLOCKED', str(exc), file=sys.stderr)
        return 1
    except Exception:
        print('SWING_GUARD_BLOCKED UNKNOWN', file=sys.stderr)
        return 1
    print('SWING_GUARD_OK', args.action)
    return 0


if __name__ == '__main__':
    sys.exit(main())
