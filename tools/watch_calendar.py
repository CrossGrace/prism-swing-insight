"""Bounded extension of the private KRX calendar with the KIS open-day register."""
from datetime import date, timedelta
from urllib.parse import urlencode
from urllib.request import Request

from mi_service.dbv1.core import Store, check, continuous_phases
from mi_service.kis_collector import SessionCalendar
from mi_service.store import digest, encode, local_day, now
from swing_insight.kis_minutes import BASE_URL

# KRX 2026-12-17 notice. The holiday endpoint does not report special hours.
SPECIAL = {'2027-01-04': ('10:00', '15:30')}
# Require another verified schedule before the next delayed exam opening.
HOURS_THROUGH = '2027-10-31'


def extend(config, rows):
    old = SessionCalendar(config)
    start = date.fromisoformat(old.last) - timedelta(days=3)
    check(config.get('watch_prices') == 1 and 5 <= len(rows) <= 100, 'CALENDAR_PAGE')
    sessions = list(config['sessions'])
    phases = dict(config.get('continuous', {}))
    through = old.last
    for i, row in enumerate(rows):
        day = start + timedelta(days=i)
        key = day.isoformat()
        check(row['bass_dt'] == day.strftime('%Y%m%d') and row['opnd_yn'] in ('Y','N'), 'CALENDAR_SEQUENCE')
        opened = row['opnd_yn'] == 'Y'
        if key <= old.last:
            check(bool(old.session(key)) == opened, 'CALENDAR_CONFLICT')
            continue
        if key > HOURS_THROUGH:
            break
        check(not opened or day.weekday() < 5, 'CALENDAR_WEEKEND')
        check(key not in SPECIAL or opened, 'CALENDAR_SPECIAL')
        through = key
        if not opened:
            continue
        opening, closing = SPECIAL.get(key, ('09:00','15:30'))
        sessions.append(dict(date=key, sequence=sessions[-1]['sequence']+1, open=opening, close=closing))
        if key in SPECIAL:
            phases[key] = dict(start=key+'T'+opening+':00+09:00',end=key+'T15:20:00+09:00')
    check(through > old.last, 'HOURS_REVIEW')
    result = dict(config, coverage={**config['coverage'],'to':through}, sessions=sessions,
                  continuous=phases, revision='watch.'+digest([config['revision'],rows]))
    continuous_phases(result, SessionCalendar(result))
    return result


def maintain(store, client, get_token):
    last = date.fromisoformat(store.cal.last)
    if (last-date.fromisoformat(local_day(now()))).days >= 30:
        return store
    start = last - timedelta(days=3)
    params = dict(BASS_DT=start.strftime('%Y%m%d'),CTX_AREA_NK='',CTX_AREA_FK='')
    req = Request(BASE_URL+'/uapi/domestic-stock/v1/quotations/chk-holiday?'+urlencode(params),
                  headers={'authorization':'Bearer '+get_token(client), 'appkey':client.app_key,
                           'appsecret':client.app_secret, 'tr_id':'CTCA0903R','custtype':'P'})
    payload = client._get_json(req)
    check(payload['rt_cd']=='0' and payload['msg_cd']=='KIOK0500', 'CALENDAR_RESPONSE')
    rows = [{k:r[k] for k in ('bass_dt','opnd_yn')} for r in payload['output']]
    config = extend(store.config, rows)
    with store.write() as db:
        check(store.lane=='archive' and store.rev==db.execute('SELECT revision FROM db1_config').fetchone()[0],
              'CALENDAR_CHANGED')
        db.execute('CREATE TABLE IF NOT EXISTS watch_versions(revision TEXT PRIMARY KEY, config TEXT)')
        db.execute('INSERT OR IGNORE INTO watch_versions SELECT revision,calendar FROM db1_config')
        db.execute('CREATE TABLE IF NOT EXISTS watch_calendar(revision TEXT PRIMARY KEY, received TEXT, page TEXT)')
        db.execute('INSERT INTO watch_calendar VALUES(?,?,?)',(digest(config),now(),encode(rows)))
        db.execute('UPDATE db1_config SET calendar=?,revision=?',(encode(config),digest(config)))
    return Store(store.root)
