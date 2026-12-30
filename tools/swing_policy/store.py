"""Private SQLite store. A stale writer never replaces a newer selection."""
from contextlib import contextmanager
import fcntl
import os
import sqlite3
import stat

from mi_service.store import decode, digest, encode, now
from .contract import LADDERS, Failure, require


@contextmanager
def transaction(root):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = root.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077, 2,
            '정책 저장소 폴더는 본인만 읽을 수 있어야 합니다(권한 700).')
    path = root / 'policy.sqlite3'
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                and not info.st_mode & 0o077)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Failure(5, '다른 정책 작업이 진행 중입니다.') from None
        # The file lock already keeps other writers out. This wait is for a page that is reading.
        db = sqlite3.connect(path, timeout=10)
        try:
            with db:
                db.executescript("""
                    BEGIN IMMEDIATE;
                    CREATE TABLE IF NOT EXISTS policies(id TEXT PRIMARY KEY, body TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS runs(id TEXT, at TEXT, grade TEXT, result TEXT);
                    CREATE TABLE IF NOT EXISTS selections(revision INTEGER PRIMARY KEY, id TEXT, previous INTEGER);
                    CREATE TABLE IF NOT EXISTS shadow(day TEXT, id TEXT, body TEXT, PRIMARY KEY(day,id));
                    CREATE TABLE IF NOT EXISTS events(at TEXT, uid INTEGER, action TEXT, id TEXT);
                    CREATE TABLE IF NOT EXISTS lab(id TEXT NOT NULL, ticker TEXT NOT NULL, day TEXT NOT NULL,
                        revision INTEGER NOT NULL, body TEXT NOT NULL, at TEXT NOT NULL,
                        PRIMARY KEY(id,ticker,day,revision));
                    CREATE TABLE IF NOT EXISTS lab_runs(at TEXT NOT NULL, ticker TEXT NOT NULL, through TEXT,
                        waiting TEXT, reason TEXT, added INTEGER NOT NULL, revised INTEGER NOT NULL);
                    CREATE TRIGGER IF NOT EXISTS lab_fixed BEFORE UPDATE ON lab
                        BEGIN SELECT RAISE(ABORT,'append only'); END;
                    CREATE TRIGGER IF NOT EXISTS lab_kept BEFORE DELETE ON lab
                        BEGIN SELECT RAISE(ABORT,'append only'); END;
                """)
                yield db
        finally:
            db.close()
    finally:
        os.close(fd)


def event(db, action, key):
    db.execute('INSERT INTO events VALUES(?,?,?,?)', (now(), os.getuid(), action, key))


def lookup(db, key):
    row = db.execute('SELECT body FROM policies WHERE id=?', (key,)).fetchone()
    if row is None:
        return None
    grade, run = db.execute('SELECT grade,result FROM runs WHERE id=? ORDER BY rowid DESC LIMIT 1',
                            (key,)).fetchone()
    return dict(policy=decode(row[0]), grade=grade, replay=decode(run), fixed=key == 'R4')


MOST = 16       # each page lists only its own stock, and the evening run of eleven takes twenty seconds


def lab_policies(db):
    """[(policy, registered at)] of the ladders that run side by side."""
    return [(policy, at) for body, at in db.execute(
        'SELECT body,(SELECT min(at) FROM runs r WHERE r.id=p.id) FROM policies p ORDER BY rowid')
        if (policy := decode(body))['contract'] in LADDERS]


def register(db, policy, compute, busy):
    key = policy['id']
    found = lookup(db, key)
    if found:
        require(encode(found['policy']) == encode(policy), 2, '같은 이름에 다른 정책이 있습니다.')
        if found['grade'] != '대기' or busy:
            return dict(found, duplicate=True)
    parent = policy['parent']
    if parent:
        require(lookup(db, parent), 6, '바탕 정책을 먼저 등록하십시오.')
    if policy['contract'] in LADDERS:
        require(len(lab_policies(db)) < MOST, 4, f'나란히 돌리는 정책은 {MOST}개까지입니다.')
        grade, run = '모의 전용', None
    elif policy['rules']['dips'] is not None or policy['rules']['maxHoldDays'] != 3:
        grade, run = '엔진 미지원', None
    elif busy:
        grade, run = '대기', None
    else:
        grade, run = compute(policy)
    if not found:
        db.execute('INSERT INTO policies VALUES(?,?)', (key, encode(policy)))
    db.execute('INSERT INTO runs VALUES(?,?,?,?)', (key, now(), grade, encode(run)))
    event(db, 'register', key)
    return lookup(db, key)


def selection(db, revision=None):
    row = (db.execute('SELECT * FROM selections ORDER BY revision DESC LIMIT 1') if revision is None
           else db.execute('SELECT * FROM selections WHERE revision=?', (revision,))).fetchone()
    return row or (0, 'R4', None)


def choose(db, key, expected):
    revision, current, previous = selection(db)
    require(expected is None or expected == revision, 5, '선택 번호가 변경됐습니다.')
    action = 'select' if key else 'rollback'
    if not key:
        require(previous is not None, 6, '되돌릴 선택이 없습니다.')
        _, key, previous = selection(db, previous)
    else:
        previous = revision
    item = lookup(db, key)
    require(item, 6, '등록된 정책이 없습니다.')
    require(item['grade'] not in ('대기', '엔진 미지원', '모의 전용'), 4, '지금은 선택할 수 없습니다.')
    require(lookup(db, 'R4') and lookup(db, 'R4')['replay'], 6, '고정 비교 정책의 검증이 필요합니다.')
    if key != current:
        revision += 1
        db.execute('INSERT INTO selections VALUES(?,?,?)', (revision, key, previous))
        event(db, action, key)
    return dict(id=key, revision=revision, grade=item['grade'], paperOnly=True,
                warning='비용 차감 후 손실 또는 낙폭 한도 초과' if item['grade'] == '탈락' else None)


GAP_REASONS = frozenset(('CLOSE_INPUT_MISSING', 'PLAN_MISSING', 'STATUS_MISSING', 'CLOSE_INCOMPLETE', 'PLAN_LATE',
                         'PLAN_UNFINISHED'))


def seal_shadow(body):
    """Hash new records without changing any existing row."""
    return dict(body, recordHash=digest(body))


def shadow_records(db, key):
    records = {}
    for day, raw in db.execute('SELECT day,body FROM shadow WHERE id=? ORDER BY day', (key,)):
        body = decode(raw)
        require(type(body) is dict and body.get('date') == day and body.get('id') == key,
                6, '이전 모의 기록이 변경됐습니다.')
        if 'recordHash' in body:
            require(body['recordHash'] == digest({k:v for k,v in body.items() if k != 'recordHash'}),
                    6, '이전 모의 기록이 변경됐습니다.')
        if body.get('status') == 'GAP':
            require('recordHash' in body and body.get('reason') in GAP_REASONS,
                    6, '이전 누락 기록이 변경됐습니다.')
        else:
            require(isinstance(body.get('inputHash'), str) and isinstance(body.get('start'), str),
                    6, '이전 모의 기록이 변경됐습니다.')
        records[day] = body
    return records


def shadow_gap(db, day, key, reason):
    require(reason in GAP_REASONS)
    body = seal_shadow(dict(date=day, id=key, status='GAP', reason=reason, paperOnly=True))
    db.execute('INSERT INTO shadow VALUES(?,?,?)', (day, key, encode(body)))
    event(db, 'shadow_gap', key)
    return body


def shadow(db, day, calculate):
    _, key, _ = selection(db)
    item = lookup(db, key)
    require(item and item['replay'], 6, '검증된 정책이 없습니다.')
    existing = db.execute('SELECT body FROM shadow WHERE day=? AND id=?', (day, key)).fetchone()
    if existing:
        return dict(decode(existing[0]), duplicate=True)
    result = dict(calculate(item['policy']['rules']), id=key, paperOnly=True)
    require(result['date'] == day, 6, '날짜가 일치하지 않습니다.')
    result = seal_shadow(result)
    db.execute('INSERT INTO shadow VALUES(?,?,?)', (day, key, encode(result)))
    event(db, 'shadow', key)
    return result
