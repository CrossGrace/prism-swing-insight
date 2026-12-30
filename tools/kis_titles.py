"""R1 KIS reference only. Daily files never enter a decision or trading ledger."""
import argparse
from datetime import date, datetime, time
import os
from pathlib import Path
import signal
from time import sleep

from research.swing.universe import PRIMARY as DAILY, TARGETS as EXTRA
from research.swing_news.kis_probe import PROVIDER, QUERY
from research.swing_news.store import KST, canonical, digest
from tools.swing_feed_protocol import number, decimal

# EXTRA packets are stored only. No prompt, ledger, rule or screen reads them.
CALLS = 30  # Primary symbols, including the token and one retry.
EXTRA_CALLS = 18  # Five headline pages and one flow query for each extra symbol.
WORDS = {
    '010060': ('oci', '폴리실리콘'), '005850': ('에스엘', '자동차부품', '헤드램프'),
    '005930': ('삼성전자', '반도체'), '000660': ('하이닉스', '반도체', 'hbm'),
    '009830': ('한화솔루션', '태양광'), '012330': ('현대모비스', '자동차부품'),
    '010120': ('lselectric', 'ls일렉트릭', '전력기기', '변압기'),
}


def cutoff(day):
    return datetime.combine(date.fromisoformat(day), time(8, 33), KST)


def window(code, day, previous):
    lower, upper = cutoff(previous), cutoff(day)
    if code not in WORDS or lower >= upper:
        raise ValueError('WINDOW')
    if code in ('010060', '005850') and lower.date() <= date(2026, 9, 10):
        raise ValueError('SEALED')
    return lower, upper


def headlines(fetch, code, day, previous):
    """Exclusive lower bound avoids double counting a publication at exactly 08:33."""
    lower, cursor = window(code, day, previous)
    ids, texts, result = set(), set(), []
    for _ in range(5):
        params = dict(QUERY, FID_INPUT_ISCD=code, FID_INPUT_DATE_1=cursor.strftime('%Y%m%d'),
                      FID_INPUT_HOUR_1=cursor.strftime('%H%M%S'))
        rows = fetch('news-title', PROVIDER, params)
        if not isinstance(rows, list) or len(rows) > 40:
            raise ValueError('PAGE')
        oldest = cursor
        for row in rows:
            try:
                stamp = row['data_dt'] + row['data_tm']
                if len(row['data_dt']) != 8 or len(row['data_tm']) != 6 or not stamp.isdigit():
                    continue
                published = datetime.strptime(stamp, '%Y%m%d%H%M%S').replace(tzinfo=KST)
                if published > cursor:
                    continue
                oldest = min(oldest, published)
                if published <= lower or not any(
                        str(row.get(f'iscd{i}', '')).strip() == code for i in range(1, 11)):
                    continue
                key = row['cntt_usiq_srno'].strip()
                title = ' '.join(row['hts_pbnt_titl_cntt'].split())
            except (KeyError, TypeError, AttributeError, ValueError):
                continue
            if not key or not title or key in ids or title in texts:
                continue
            ids.add(key)
            texts.add(title)
            result.append(dict(id=key, publishedAt=published.isoformat(), title=title, tagged=True))
        if len(rows) < 40 or oldest <= lower or oldest == cursor:
            break
        cursor = oldest
    return sorted(result, key=lambda r: (r['publishedAt'], r['id']), reverse=True)


def quality(code, titles):
    # Fixed display threshold; limited 2026-09-14 check documented in research/swing_news.
    tagged = sum(r['tagged'] is True for r in titles)
    hits = sum(any(word in r['title'].lower().replace(' ', '') for word in WORDS[code])
               for r in titles if r['tagged'] is True)
    status = 'OK' if tagged >= 3 and 2*hits >= tagged else 'THIN' if tagged else 'MISSING'
    return dict(status=status, titles=len(titles), tagged=tagged, nameHit=hits)


def packet(code, day, previous, titles, index, flow, *, live=False, received=None):
    lower, upper = window(code, day, previous)
    if type(titles) is not list or len(titles) > 200:
        raise ValueError('TITLES')
    ids, texts = set(), set()
    for row in titles:
        if (not isinstance(row, dict) or set(row) != {'id', 'publishedAt', 'title', 'tagged'}
                or row['tagged'] is not True
                or any(not isinstance(row[k], str) or not row[k].strip() for k in ('id', 'title', 'publishedAt'))
                or row['id'] != row['id'].strip() or row['title'] != ' '.join(row['title'].split())
                or row['id'] in ids or row['title'] in texts):
            raise ValueError('INVALID_TITLE')
        published = datetime.fromisoformat(row['publishedAt'])
        if (published.tzinfo is None or not lower < published <= upper
                or published.astimezone(KST).isoformat() != row['publishedAt']):
            raise ValueError('OUTSIDE_CUTOFF')
        ids.add(row['id'])
        texts.add(row['title'])
    body = dict(version=1, ticker=code, day=day, cutoff=upper.isoformat(),
                origin='live' if live else 'reconstructed', decisionEligible=False,
                numbers=[dict(id='KIS.0001', value=index, observedDay=previous, basis='market_close')],
                flows=[dict(day=previous, foreign=flow[0], institution=flow[1])],
                titles=titles, quality=quality(code, titles))
    if live:
        body['receivedAt'] = received.isoformat() if received else None
    return dict(body, inputHash=digest(body))


def persist(db, body, previous, *, extra=()):
    flow = body['flows'][0]
    expected = packet(body['ticker'], body['day'], previous, body['titles'],
                      body['numbers'][0]['value'], (flow['foreign'], flow['institution']))
    if extra:
        expected = extend_numbers(expected, extra)
    if canonical(body) != canonical(expected):
        raise ValueError('RECONSTRUCTED_ONLY')
    with db:
        init_packets(db)
        db.execute('INSERT INTO packets(ticker,day,payload) VALUES(?,?,?)',
                   (body['ticker'], body['day'], canonical(body)))


def extend_numbers(body, extra):
    from math import isfinite
    from tools.display_fred_history import CODES, MONTHLY

    allowed = {'FRED.' + c for c in CODES if c not in MONTHLY}
    seen = set()
    for row in extra:
        key, value, day = row['id'], row['value'], row['observedDay']
        if (key in seen or key not in allowed | {'KIS.SECTOR', 'FRED.CPIAUCSL', 'FRED.UNRATE'}
                or set(row) != {'id','value','observedDay','basis'}
                or row['basis'] != ('release' if key[5:] in MONTHLY else 'market_close')
                or (day is not None and not date.fromisoformat(day).isoformat() == day < body['day'])
                or (value is not None and (day is None or type(value) not in (int,float)
                                           or not isfinite(value) or key not in allowed))):
            raise ValueError('INVALID_NUMBER')
        seen.add(key)
    data = dict(body, numbers=body['numbers'] + list(extra))
    data.pop('inputHash')
    return dict(data, inputHash=digest(data))


def init_packets(db):
    db.execute('''CREATE TABLE IF NOT EXISTS packets(
          ticker TEXT NOT NULL, day TEXT NOT NULL, payload TEXT NOT NULL,
          origin TEXT NOT NULL DEFAULT 'reconstructed' CHECK(origin='reconstructed'),
          decision_eligible INTEGER NOT NULL DEFAULT 0 CHECK(decision_eligible=0),
          PRIMARY KEY(ticker,day))''')


def previous_value(fetch, previous, code):
    key = previous.replace('-', '')
    if code:
        rows = fetch('investor-trade-by-stock-daily', 'FHPTJ04160001',
                     dict(FID_COND_MRKT_DIV_CODE='J', FID_INPUT_ISCD=code, FID_INPUT_DATE_1=key,
                          FID_ORG_ADJ_PRC='0', FID_ETC_CLS_CODE=''))
    else:
        rows = fetch('inquire-daily-indexchartprice', 'FHKUP03500100',
                     dict(FID_COND_MRKT_DIV_CODE='U', FID_INPUT_ISCD='0001', FID_INPUT_DATE_1=key,
                          FID_INPUT_DATE_2=key, FID_PERIOD_DIV_CODE='D'))
    row, = [r for r in rows if r['stck_bsop_date'] == key]
    if code:
        return number(row.get('frgn_ntby_qty')), number(row.get('orgn_ntby_qty'))
    value = decimal(row.get('bstp_nmix_prpr'))
    return value if value and value > 0 else None


def daily(root, previous, client, kis, clock, wait=sleep, *, timeout=None, codes=DAILY):
    from tools.pointb_local import save

    start = clock().astimezone(KST)
    day = start.date().isoformat()
    deadline = cutoff(day).replace(minute=35)
    if not cutoff(day) <= start < deadline:
        raise ValueError('OUTSIDE_SLOT')
    folder = root/day
    # Exclusive day reservation prevents a second process/restart resetting the budget.
    folder.mkdir(mode=0o700, parents=True)
    calls, limit = 0, CALLS

    def invoke(fn, *args):
        nonlocal calls
        if calls >= limit or clock() >= deadline:
            raise TimeoutError
        calls += 1
        if timeout is None:
            return fn(*args)
        signal.setitimer(signal.ITIMER_REAL, min(timeout, max(0.01, (deadline-clock()).total_seconds())))
        try:
            return fn(*args)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)

    def fetch(api, tr, params):
        nonlocal raw_count, whole
        body = invoke(kis, client, 'quotations/'+api, tr, params)
        rows = body['output' if tr == PROVIDER else 'output2']
        if tr == PROVIDER:
            if not isinstance(rows, list) or any(not isinstance(r, dict) or not
                    all(isinstance(r.get(k), str) and r[k].strip()
                        for k in ('data_dt','data_tm','cntt_usiq_srno','hts_pbnt_titl_cntt'))
                    for r in rows):
                raise ValueError('PAGE')
            for row in rows:
                stamp = row['data_dt'] + row['data_tm']
                if len(row['data_dt']) != 8 or len(row['data_tm']) != 6 or not stamp.isdigit():
                    raise ValueError('PAGE')
                datetime.strptime(stamp, '%Y%m%d%H%M%S')
            raw_count += len(rows)
            # The whole window was read once a page is not full or goes back to its lower bound.
            lower = cutoff(previous).strftime('%Y%m%d%H%M%S')
            whole = len(rows) < 40 or min(r['data_dt']+r['data_tm'] for r in rows) <= lower
        return rows

    def diagnostic(kind, code, reason):
        print('KIS_REFERENCE', attempt+1, kind, code or 'index', reason, 'calls', calls, flush=True)

    def failure(exc):
        if isinstance(exc, TimeoutError):
            return 'TIMEOUT'
        if isinstance(exc, OSError) or str(exc) == 'KIS_TRANSPORT_FAILED':
            return 'TRANSPORT'
        if hasattr(exc, 'code') or str(exc).startswith('KIS_TOKEN_REJECTED_'):
            return 'REJECTED'
        return 'INVALID_RESPONSE'

    jobs = [('titles', c) for c in codes] + [('daily', c) for c in (*codes, None)]
    values, received, empty = {}, {}, set()
    whole, read, answered = False, set(), {}  # Symbols whose title window was read to its end, and their packets.
    for attempt in range(2):
        if attempt:
            if not jobs or calls >= CALLS or (deadline-clock()).total_seconds() <= 60:
                break
            wait(60)
        if not client.token:
            try:
                invoke(client.ensure_token)
            except Exception as exc:
                diagnostic('auth', 'token', failure(exc))
                continue
        pending = []
        for job in jobs:
            kind, code = job
            raw_count = 0
            # Never turn a valid empty first result into a failure merely because
            # the optional second request cannot start. A failed request still counts.
            if job in empty and (calls >= 30 or clock() >= deadline):
                continue
            empty.discard(job)
            try:
                if kind == 'titles':
                    read.discard(code)
                    value = headlines(fetch, code, day, previous)
                    if whole:
                        read.add(code)
                else:
                    value = previous_value(fetch, previous, code)
                if kind == 'titles' and not value:
                    # A valid empty window remains MISSING. Retry it once, without
                    # conflating it with an API failure or inventing a headline.
                    empty.add(job)
                    diagnostic(kind, code, 'NO_MATCH' if raw_count else 'EMPTY')
                    if not attempt:
                        pending.append(job)
                elif value is None or (isinstance(value, tuple) and None in value):
                    diagnostic(kind, code, 'MISSING_VALUE')
                    pending.append(job)
                values[job] = value
                if value is not None and value != []:
                    received[job] = clock()
            except Exception as exc:
                diagnostic(kind, code, failure(exc))
                pending.append(job)
        jobs = pending

    def keep(code, body):
        save(folder/(code+'.json'), body)
        if code in read:
            answered[code] = body['inputHash']

    # Finish and persist all primary packets before spending the extra budget.
    # A failed extra headline query must never create a live packet.
    unsent = []     # Extra symbols whose headline request got no answer from the network.

    def save_extra(code):
        nonlocal raw_count
        kind, raw_count, flow = 'titles', 0, (None, None)
        try:
            titles = headlines(fetch, code, day, previous)
            if whole:
                read.add(code)
            seen = clock()
            if not titles:
                diagnostic(kind, code, 'NO_MATCH' if raw_count else 'EMPTY')
            kind = 'daily'
            try:
                flow = previous_value(fetch, previous, code)
                seen = clock()
            except Exception as exc:
                diagnostic(kind, code, failure(exc))
            kind = 'packet'
            keep(code, packet(code, day, previous, titles, values.get(('daily', None)), flow, live=True, received=seen))
        except Exception as exc:
            diagnostic(kind, code, failure(exc))
            if kind == 'titles' and failure(exc) == 'TRANSPORT':
                unsent.append(code)

    for code in (*codes, *EXTRA):
        if code in EXTRA:
            if client.token and clock() < cutoff(day).replace(minute=34, second=45):
                limit, deadline = CALLS+EXTRA_CALLS, cutoff(day).replace(minute=34, second=45)
                save_extra(code)
            continue
        latest = max((at for (_, c), at in received.items() if c in (code, None)), default=None)
        body = packet(code, day, previous, values.get(('titles', code), []),
                      values.get(('daily', None)), values.get(('daily', code), (None, None)),
                      live=True, received=latest)
        keep(code, body)
    # The window of the next day begins at this cutoff, so nothing else fills this gap. Ask once more, within the same
    # limits. A refusal, a rate limit or an invalid answer is not asked again. Primary symbols had their second attempt.
    attempt = 1
    for code in tuple(unsent):
        if calls < limit and clock() < deadline:
            save_extra(code)
    # An empty packet alone can also mean a failed query. This record beside the day folders tells the two apart.
    # It comes after all packets, and an error here changes neither them nor the exit code.
    try:
        save(root/'answered'/(day+'.json'), dict(version=1, day=day, answered=answered))
    except Exception as exc:
        diagnostic('answered', day, type(exc).__name__)
    # Budget or deadline may prevent a retry. Only successful empty
    # responses qualify as no news, never a failed last attempt.
    return int(bool(set(jobs) - empty))


def main():
    from tools import swing_health as health
    from tools.selected_paper import watched
    from tools.watch_prices import HOME

    os.umask(0o077)
    root = Path(os.environ.get('PRISM_KIS_TITLES_ROOT', Path.home()/'.local/state/prism-kis-titles'))
    if not root.is_absolute() or root.resolve() != root or root == Path('/'):
        raise ValueError('ROOT')
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        raise ValueError('ROOT')

    def clock():
        return datetime.now(KST)

    previous, session = health.calendar(clock())
    if not session:
        return 0

    def timeout(*_):
        raise TimeoutError

    signal.signal(signal.SIGALRM, timeout)
    # A first pass has at most 20 calls including token issuance. At 2.5s
    # including the client's 1.1s throttle, a punctual run leaves room to retry.
    # Extra symbols only start after the primary packets are saved.
    # A later stock of the watchlist takes the place of one that left. The number of calls stays the same.
    return daily(root, previous, health.minute_client(), health.kis, clock, timeout=2.5,
                 codes=tuple(code for code in watched(HOME) if code in WORDS)[:len(DAILY)])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['daily'])
    parser.parse_args()
    try:
        raise SystemExit(main())
    except Exception:
        raise SystemExit(2)
