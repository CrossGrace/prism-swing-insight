"""Read-only checks for a Swing release, whether or not a standing approval is in force.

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
RULES = tuple('rule:' + key for key in ('funding', 'dayLoss', 'totalLoss', 'noBuyDates', 'emergency'))
SHA = re.compile(r'[0-9a-f]{40}')
DAY = re.compile(r'\d{4}-\d{2}-\d{2}')


class GuardError(Exception):
    """A public reason code without private data."""


def require(ok, code):
    if not ok:
        raise GuardError(code)


def refuse(code, names):
    """Block when there are names. Only file names and rule keys, never a value."""
    require(not names, ' '.join((code, *names)))


def git_text(repo, *args):
    try:
        result = subprocess.run(['git', '-C', str(repo), *args], capture_output=True,
                                text=True, timeout=15, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise GuardError('GIT_UNAVAILABLE') from None
    require(result.returncode == 0, 'GIT_CHECK')
    return result.stdout


def git(repo, *args):
    return git_text(repo, *args).strip()


def blobs(repo, commit, names):
    """{name: blob ID} of those files that this commit has."""
    rows = [line.split('\t') for line in git(repo, 'ls-tree', '-r', '--full-tree', commit, '--', *names).splitlines()]
    return {name: info.split()[2] for info, name in rows}


def bound_files():
    """Every file that an approval of any stock and policy is bound to."""
    from tools.swing_live_approval import CORE, STANDING, sources
    from tools.swing_live_symbols import NAMES
    return list(dict.fromkeys([*PROTECTED, *(name for policy in STANDING for ticker in NAMES
                                             for name in sources(ticker, policy)), *sources(next(iter(NAMES)), 'r10', CORE)]))


def revision(old, new, repo=REPO, changes=()):
    """`changes` must name exactly the bound files that differ."""
    require(SHA.fullmatch(old or '') and SHA.fullmatch(new or '') and old != new, 'SHA')
    require(git(repo, 'rev-parse', 'HEAD') == new, 'CANDIDATE_HEAD')
    require(not git(repo, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching'), 'CANDIDATE_DIRTY')
    git(repo, 'merge-base', '--is-ancestor', old, new)
    files = bound_files()
    require(set(changes) <= {*files, *RULES}, 'CHANGES_LIST')      # an unknown name is not repeated
    before, after = blobs(repo, old, files), blobs(repo, new, files)
    require(all(name in before and name in after for name in PROTECTED), 'GIT_CHECK')
    # A file that is new is not a change. One that is gone blocks also when it is named.
    changed = [name for name in files if name in before and after.get(name) != before[name]]
    unnamed = [name for name in changed if name not in changes or name not in after]
    refuse('PROTECTED_POLICY_CHANGED' if set(unnamed) & set(PROTECTED) else 'RULES_CHANGED', unnamed)
    refuse('CHANGES_LIST', [name for name in changes if name in files and name not in changed])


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


def approval_time(now, calendar):
    """In the morning of a trading day the user could not approve again in time."""
    now = now.astimezone(KST)
    require(calendar(now)[1] is None or now.time() >= time(8), 'APPROVAL_TIME')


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
    rows = [(name, file_digest(root / f'{name}.json')) for name in ('standing-r5', 'standing-r6', 'standing-r7', 'standing-a1', 'standing-r10')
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


def validate_proof(path, root, old, new, others=(), extra=None):
    """`extra`: the named changes and the approvals that end, as stated() gives them."""
    data = read_proof(path)
    require(isinstance(data, dict) and data.get('version') == 1 and data.get('old') == old
            and data.get('new') == new and data.get('snapshot') == snapshot(root)
            and data.get('others', {}) == snapshots(others)
            and {key: data[key] for key in ('changes', 'ends') if key in data} == (extra or {}), 'PROOF_MISMATCH')


def static_check(root, old, new, now, changes=()):
    """(config, approval) of OCI. The approval is None when it is not in force."""
    # Imports are deliberately confined to execution. Importing the module is
    # safe in tests and cannot contact the broker or read live state.
    from tools.swing_health import calendar_info

    revision(old, new, REPO, changes)
    deployment_time(now, calendar_info)
    stopped_services()
    if ended(root, now):
        from tools.swing_live_policy import Config
        return Config(root=root), None
    return approved(root, now, None, old, changes)


def approved(root, now, ticker=None, old=None, changes=()):
    """The config and the standing approval of the stock in this folder. `ticker` is None for OCI.

    The approval fits this version, or the named changes end it. Then it has the entry `differs`, see ending().
    """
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
    days = set(Config.no_buy_dates) | (own_days(ticker) if ticker else set())
    dated = 'rule:noBuyDates' in changes
    require(isinstance(dates, list) and all(isinstance(d, str) and
            date.fromisoformat(d).isoformat() == d for d in dates) and
            dates == sorted(set(dates)) and (dated or days <= set(dates)), 'STANDING_DATES')
    require(width is None or type(width) in (int, float) and 0 < width < 30, 'STANDING_STOP')
    # A named value is compared with that of this version. Any other one is taken from the approval.
    if dated:
        dates = sorted(days)
    if 'rule:emergency' in changes:
        width = Config.emergency_stop_pct
    cfg = Config(root=root, policy=policy, no_buy_dates=tuple(dates), emergency_stop_pct=width,
                 **(dict(ticker=ticker, name=NAMES[ticker]) if ticker else {}))
    try:
        consent = standing(cfg, now)
    except ValueError:
        consent = ending(cfg, record, now, old, changes)
        if not consent:
            raise
    require(isinstance(consent.get('binding'), str) and
            re.fullmatch(r'[a-f0-9]{64}', consent['binding']), 'STANDING_BINDING')
    return cfg, consent


def ending(cfg, record, now, old, changes):
    """The approval that ends with this release, with the rules that differ. None if something else is wrong with it.

    Its files must be those of the old version. Otherwise it did not count in the running version either.
    """
    from mi_service.store import digest
    from tools.swing_live_approval import active_since, core_of, rules, share_of, sources

    core = core_of(record)
    its, new = record['rules'], rules(cfg, share_of(record), core)
    differs = sorted('rule:' + key for key in new if its.get(key) != new[key])
    if record['version'] != 1 or set(its) != set(new) or not differs or not set(differs) <= {'rule:revision', *RULES}:
        return None
    active_since(cfg.root, now, record['at'])
    files = sources(cfg.ticker, cfg.policy, core)
    kept = blobs(REPO, old, files)
    require(its['revision'] == digest([digest(git_text(REPO, 'cat-file', 'blob', kept[name])) for name in files if name in kept]),
            'STANDING_OLD')
    refuse('RULES_CHANGED', [name for name in differs if name in RULES and name not in changes])
    # A newly bound file alone ends no approval: nobody has named a change.
    require('rule:revision' not in differs or set(files) & set(changes),
            ' '.join(('RULES_CHANGED', *(name for name in files if name not in kept))))
    return dict(record, differs=differs)


def ended(root, now):
    """Whether the approval given last was ended: the emergency stop, or taken back since by the user or the program.

    What cannot be read is not an ended approval. approved() then blocks.
    """
    try:
        from tools.swing_live_approval import STANDING, killed
        from tools.swing_live_executor import standing_policy
        from tools.swing_live_ledger import control
        from tools.swing_live_symbols import given
        if killed(root) or not given(root):
            return True
        at = control(root / STANDING[standing_policy(root, lambda: now)])['at']
        revoked = control(root / 'revoked.json')
        return bool(revoked) and datetime.fromisoformat(revoked['at']) >= datetime.fromisoformat(at)
    except Exception:
        return False


def other_stocks(root, now, old=None, changes=()):
    """(config, approval) of every other live stock that is approved or holds shares. The approval is None without one.

    An approval that was ended needs no version. One that does not fit this version is treated as that of OCI.
    Days without buying that this version no longer has do not block, see approved(). They still end the approval.
    """
    from tools.swing_live_ledger import exposed
    from tools.swing_live_symbols import taking_part

    found = []
    for cfg in taking_part(root, lambda: now)[1:]:
        if not ended(cfg.root, now):
            found.append(approved(cfg.root, now, cfg.ticker, old, changes))
        elif exposed(cfg.root, now.astimezone(KST).date().isoformat(), lambda: now):
            found.append((cfg, None))
    return found


def stated(stocks, changes):
    """What the proof says about a change of rules: the names and {ticker: policy} of the approvals that end."""
    ends = {cfg.ticker: (cfg.policy, given['differs']) for cfg, given in stocks if given and 'differs' in given}
    refuse('CHANGES_LIST', [name for name in changes if name in RULES and
                            not any(name in differs for _, differs in ends.values())])
    return dict(**(dict(changes=sorted(changes)) if changes else {}),
                **(dict(ends={ticker: policy for ticker, (policy, _) in ends.items()}) if ends else {}))


def snapshots(others):
    return {cfg.ticker: snapshot(cfg.root, main=False) for cfg, _ in others}


def session_binding(root, record, clock):
    """The account in which the shares were bought."""
    from tools.swing_live_ledger import LIVE, Ledger
    from tools.swing_live_a1 import book as book_of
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
    from tools.swing_live_a1 import book as book_of

    book = book_of(LIVE, policy)       # R6, R7, A1 and R10 continue a position of R5
    require(record['mode'] == LIVE and book_of(LIVE, record['policy']) == book and exposure == [book], 'UNMATCHED_HOLDING')
    ledger = Ledger(root / record['date'], book, clock)
    state = ledger.state
    require(state.session and state.position and not (ledger.torn or state.halt or state.open() or state.unresolved),
            'HOLDING_UNRESOLVED')
    kept = state.position
    require(type(kept['qty']) is int and kept['qty'] > 0 and
            all(kept[name] == position[name] for name in ('qty', 'stage')) and
            (kept.get('core') or {}).get('qty', 0) == (record.get('core') or {}).get('qty', 0) and      # H1: what is never sold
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


def run(action, root, old, new, proof, production, changes=()):
    """Returns {ticker: policy} of the approvals that end with this release."""
    require(production.is_absolute() and production.resolve() == production, 'PRODUCTION_PATH')
    proof_path(proof, root, production=production)
    now = datetime.now(KST)
    cfg, consent = static_check(root, old, new, now, changes)
    others = other_stocks(root, now, old, changes)
    extra = stated([(cfg, consent), *others], changes)
    ends = extra.get('ends', {})
    require(not any(proof.is_relative_to(other.root) for other, _ in others), 'PROOF_LOCATION')
    if action == 'begin':
        timer_services()
        require(not os.path.lexists(proof), 'PROOF_EXISTS')
        if ends:
            from tools.swing_health import calendar_info
            approval_time(now, calendar_info)
        before, beside = snapshot(root), snapshots(others)
        login = broker_check(cfg, consent, now)
        for other, given in others:
            broker_check(other, given, now, login)
        # Recheck the clock, approval, executor and records after inquiries.
        _, current = static_check(root, old, new, datetime.now(KST), changes)
        again = other_stocks(root, datetime.now(KST), old, changes)
        require(consent == current and before == snapshot(root) and beside == snapshots(again)
                and [given for _, given in others] == [given for _, given in again], 'STATE_CHANGED')
        if ends:
            approval_time(datetime.now(KST), calendar_info)
        save_proof(proof, dict(version=1, old=old, new=new, snapshot=before, **(dict(others=beside) if beside else {}), **extra))
    elif action == 'check':
        if os.path.lexists(proof):
            validate_proof(proof, root, old, new, others, extra)
    elif action in ('verify', 'end'):
        validate_proof(proof, root, old, new, others, extra)
        if action == 'end':
            completed_services(production, new)
    else:
        raise GuardError('ACTION')
    return ends


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('check', 'begin', 'verify', 'end'))
    for name in ('root', 'proof', 'production'):
        parser.add_argument('--' + name, type=Path, required=True)
    parser.add_argument('--old', required=True)
    parser.add_argument('--new', required=True)
    parser.add_argument('--changes', default='', help='the changed files and rule:<key>, separated by commas')
    args = parser.parse_args(argv)
    changes = sorted(set(args.changes.split(','))) if args.changes else ()
    try:
        # Broker or library diagnostics must never expose private values.
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            ends = run(args.action, args.root, args.old, args.new, args.proof, args.production, changes)
    except GuardError as exc:
        print('SWING_GUARD_BLOCKED', str(exc), file=sys.stderr)
        return 1
    except Exception:
        print('SWING_GUARD_BLOCKED UNKNOWN', file=sys.stderr)
        return 1
    if ends:
        print('SWING_GUARD_ENDS', *(f'{ticker}:{policy}' for ticker, policy in ends.items()))
    print('SWING_GUARD_OK', args.action)
    return 0


if __name__ == '__main__':
    sys.exit(main())
