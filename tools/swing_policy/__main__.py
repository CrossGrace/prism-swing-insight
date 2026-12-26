"""Policy registry and isolated, post-close paper comparisons."""
import argparse
from datetime import datetime
import os
from pathlib import Path
import resource
import shutil
import sqlite3
import stat
import subprocess
import sys

from mi_service.locate import locate
from mi_service.store import KST, decode, digest, encode, local_day
from .contract import Failure, ID, R4, read_submission, require, verify
from . import lab
from .store import choose, lookup, register, selection, shadow, shadow_gap, shadow_records, transaction

STATE = Path.home()/'.local/state'
ROOT = STATE/'prism-swing-policy'
READY = ('PAPER_READY', 'ALREADY_SAVED')
UNFINISHED = ('RUNNING', 'FAILED', 'INCOMPLETE')
REPLAY = Path(__file__).with_name('replay.mjs')


def budget():
    os.nice(19)
    resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))


def engine(**data):
    node = shutil.which('node') or str(Path.home()/'.local/lib/node-v22.24.0/bin/node')
    result = subprocess.run([node, '--jitless', '--no-warnings', '--max-old-space-size=384', str(REPLAY)],
                            input=encode(data), text=True, capture_output=True, timeout=120,
                            env={'PATH': os.defpath}, preexec_fn=budget)
    require(result.returncode == 0, 6, '연구용 자료 또는 계산 환경을 확인하십시오.')
    return decode(result.stdout)


def compute(policy):
    e = policy['evidence']
    require(e['period']['role'] == 'selection' and not e['ai']
            and e['period']['from'] == '2025-12-23' and e['period']['to'] == '2026-07-10',
            6, '허용된 개발 자료만 재계산할 수 있습니다.')
    signals = Path(os.environ.get('PRISM_POLICY_RESEARCH', str(ROOT/'research'))) / 'sig-010060.json'
    require(not signals.is_symlink() and signals.is_file(), 6, '개발용 신호가 없습니다.')
    actual = engine(rules=policy['rules'], archive=str(locate(STATE/'prism-minute-archive/market/mi.sqlite3')),
                    signals=str(signals))
    return verify(policy, actual), actual


class MissingInput(Failure):
    def __init__(self, reason):
        super().__init__(6, '필요한 모의 입력이 없습니다.')
        self.reason = reason


def read_local(path, reason):
    # Only a genuinely absent file is a gap. Links, corrupt files and access errors fail closed.
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        raise MissingInput(reason) from None
    with os.fdopen(fd, 'rb') as f:
        info = os.fstat(f.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size < 8000000, 6, '자료 형식이 올바르지 않습니다.')
        raw = f.read(8000000)
        require(len(raw) < 8000000, 6, '자료 크기를 확인하십시오.')
    return decode(raw)


def session_days(at):
    # The calendar decides which close is due. Never substitute an older available file.
    path = locate(STATE/'prism-watchlist/market/mi.sqlite3')
    with sqlite3.connect(path.as_uri()+'?mode=ro', uri=True, timeout=2) as db:
        calendar = decode(db.execute('SELECT calendar FROM db1_config').fetchone()[0])
    today = at.date().isoformat()
    require(calendar['coverage']['from'] <= today <= calendar['coverage']['to'], 6, '거래일 범위를 확인하십시오.')
    sessions = [s for s in calendar['sessions'] if '2026-12-23' <= s['date'] <= today]
    require(sessions and (sessions[-1]['date'] < today or sessions[-1]['close'] < at.strftime('%H:%M')),
            6, '마감 자료가 없습니다.')
    require(all(b['sequence'] == a['sequence']+1 and a['date'] < b['date']
                for a, b in zip(sessions, sessions[1:])), 6, '거래일 순서를 확인하십시오.')
    return [s['date'] for s in sessions]


def saved_day(day, at):
    folder = STATE/'prism-watchlist/010060/forward/inputs'
    item = read_local(folder/(day+'.json'), 'CLOSE_INPUT_MISSING')
    row = item['row']
    as_of = datetime.fromisoformat(item['asOf'])
    received = local_day(item['asOf'])      # a later day only when the PC was off that evening
    require(item['ticker'] == '010060' and type(item['closed']) is bool and as_of.tzinfo is not None
            and day == row['date'] and (received > day if item.get('late') is True else received == day) and as_of <= at and digest(row) == item['digest'],
            6, '마감 자료를 검증할 수 없습니다.')
    first, last, bars = row['sessionStartMinute'], row['continuousLast'], row['bars']
    require(type(first) is int and type(last) is int and 0 <= first <= last < 1440 and type(bars) is list,
            6, '분봉 범위를 검증할 수 없습니다.')
    minutes = []
    for bar in bars:
        minute = bar['minute']
        require(type(minute) is int and first <= minute <= last and (not minutes or minutes[-1] < minute)
                and all(type(bar[k]) is int and bar[k] > 0 for k in ('open','high','low','close'))
                and type(bar['volume']) is int and bar['volume'] >= 0
                and bar['low'] <= min(bar['open'], bar['close'])
                and bar['high'] >= max(bar['open'], bar['close']), 6, '분봉 형식을 검증할 수 없습니다.')
        minutes.append(minute)
    incomplete = not item['closed'] or len(minutes) != last-first+1
    paper = STATE/'prism-agent-db1/paper'
    plan = read_local(paper/'sessions'/day/'plan.json', 'PLAN_MISSING')
    status = read_local(paper/'status'/day/'decision.json', 'STATUS_MISSING')
    completed = datetime.fromisoformat(plan['completed'])
    require(status['date'] == plan['date'] == day and status['status'] in READY+UNFINISHED
            and plan['mode'] == 'PAPER_ONLY' and plan['decisionEligible'] is False
            and plan['priorClose'] == row['priorCompleteClose'] and completed.tzinfo is not None
            and local_day(plan['completed']) == day and completed <= at, 6, '장전 판단을 검증할 수 없습니다.')
    answer = plan['answer']
    require(answer['action'] in ('ALLOW','AVOID','WAIT') and answer['risk'] in ('LOW','MEDIUM','HIGH')
            and type(answer['entryFactor']) in (float, int) and 0 < answer['entryFactor'] <= 5, 6, '장전 판단 오류입니다.')
    require(plan['ids'] in (['PRICE'], ['PRICE','FRED'], ['PRICE','INDEX_CLOSE'],
                            ['PRICE','FRED','INDEX_CLOSE']), 6, '장전 근거 오류입니다.')
    # Classify only structurally valid evidence. Corruption must never become a gap.
    if incomplete:
        raise MissingInput('CLOSE_INCOMPLETE')
    if status['status'] in UNFINISHED:
        # The planner stopped before confirming its own result. Never use that plan.
        raise MissingInput('PLAN_UNFINISHED')
    if completed >= datetime.fromisoformat(day+'T08:50:00+09:00'):
        raise MissingInput('PLAN_LATE')
    return dict(row, answer=answer, ids=plan['ids'])


def run_shadow(db, days, at):
    _, key, _ = selection(db)
    item = lookup(db, key)
    require(item and item['replay'], 6, '검증된 정책이 없습니다.')
    records = shadow_records(db, key)
    require(all(day in days for day in records), 6, '이전 모의 거래일을 확인할 수 없습니다.')
    start = next(iter(records), days[-1])
    rows, chain = [], None
    for day in days[days.index(start):]:
        old = records.get(day)
        if old and old.get('status') == 'GAP':
            rows, chain = [], None
            if day == days[-1]:
                return dict(old, duplicate=True)
            continue
        try:
            row = saved_day(day, at)
        except MissingInput as exc:
            require(old is None, 6, '이전 모의 입력이 누락되거나 변경됐습니다.')
            # Today's inputs can still arrive. Never seal a gap for today.
            if day == at.date().isoformat():
                return dict(date=day, id=key, status='PENDING', reason=exc.reason, paperOnly=True)
            gap = shadow_gap(db, day, key, exc.reason)
            rows, chain = [], None
            if day == days[-1]:
                return gap
            continue
        rows.append(row)
        chain = digest([chain, row])
        if old:
            require(old['inputHash'] == chain and old['start'] == rows[0]['date'],
                    6, '이전 모의 입력이 변경됐습니다.')
        if day == days[-1]:
            return shadow(db, day, lambda rules: dict(engine(days=rows, rules=rules, base=R4),
                                                       inputHash=chain, start=rows[0]['date']))
    raise Failure(6, '마감 자료가 없습니다.')


def dispatch(args, at, root):
    require(not getattr(args, 'live', False), 4, '실전 승인은 prism-swing live approve 로 합니다.')
    require(getattr(args, 'ticker', '010060') == '010060')
    if hasattr(args, 'id'):
        require(ID.fullmatch(args.id))
    cmd = args.command
    busy = '08:30' <= at.strftime('%H:%M') <= '15:40'
    # The launcher changes directory, so resolve a relative file where the user typed it.
    policy = read_submission(Path(os.environ.get('PRISM_SWING_CWD', '.'))/args.file) if cmd == 'register' else None
    if cmd == 'lab' and args.operation == 'run':
        require(not busy, 6, '장중에는 계산하지 않습니다.')
        return lab.run(root, at)
    with transaction(root) as db:
        if cmd == 'register':
            return register(db, policy, compute, busy)
        if cmd == 'list':
            return [lookup(db, key) for key, in db.execute('SELECT id FROM policies ORDER BY rowid')]
        if cmd == 'show':
            item = lookup(db, args.id)
            require(item, 6, '등록된 정책이 없습니다.')
            return item
        if cmd == 'status':
            rev, key, _ = selection(db)
            return dict(fixedPolicy='R4', connectedToLive=False, paper=key, revision=rev)
        if cmd in ('select','rollback'):
            return choose(db, getattr(args, 'id', None), args.revision)
        if cmd == 'lab':
            return lab.report(db)
        if args.operation == 'report':
            return [decode(body) for body, in db.execute('SELECT body FROM shadow ORDER BY day,id')]
        require(at.strftime('%H:%M') > '15:40', 6, '장 마감 후에만 모의 계산을 실행합니다.')
        return run_shadow(db, session_days(at), at)


def main(argv=None):
    parser = argparse.ArgumentParser(prog='prism-swing')
    parser.add_argument('group', choices=['policy'])
    commands = parser.add_subparsers(dest='command', required=True)
    for cmd in ('register', 'list', 'show', 'status', 'select', 'rollback', 'shadow', 'lab'):
        sub = commands.add_parser(cmd)
        sub.add_argument('--json', action='store_true')
        if cmd == 'register':
            sub.add_argument('file')
        if cmd in ('select', 'rollback'):
            sub.add_argument('ticker')
            sub.add_argument('--revision', type=int)
            sub.add_argument('--live', action='store_true')
        if cmd in ('show','select'):
            sub.add_argument('id')
        if cmd in ('shadow','lab'):
            sub.add_argument('operation', choices=['run','report'])
    args = parser.parse_args(argv)
    try:
        result = dispatch(args, datetime.now(KST), ROOT)
    except Failure as exc:
        print(encode(dict(error=str(exc), code=exc.code)) if args.json else str(exc))
        return exc.code
    except (OSError, sqlite3.Error, KeyError, TypeError, IndexError, ValueError, subprocess.SubprocessError):
        print(encode(dict(error='저장 또는 재계산에 필요한 자료를 확인하십시오.', code=6)))
        return 6
    if args.json:
        print(encode(result))
    else:
        for item in result if isinstance(result, list) else [result]:
            if 'policy' in item:
                print(item['policy']['id'], item['grade'], '· 사용 중 · 사용자 결정(12/23)' if item['fixed'] else '',
                      '· 이미 있음' if item.get('duplicate') else '')
            print(encode(item))
    if args.command in ('shadow', 'lab') and args.operation == 'run':
        rows = result if isinstance(result, list) else [result]
        return 6 if any(row.get('status') in ('GAP', 'PENDING', 'WAITING', 'FAILED') for row in rows) else 0
    return 0


if __name__ == '__main__':
    sys.exit(main())
