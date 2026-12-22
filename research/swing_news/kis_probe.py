"""One pinned KIS headline lookup for the already reviewed OCI reference period."""
from contextlib import closing
from datetime import datetime
import os
from urllib.parse import urlencode
from urllib.request import Request

from mi_service.store import KST
from .store import before_open, canonical, finish, reserve, store

DAY = '2026-12-18'
PROVIDER = 'FHKST01011800'
QUERY = dict(FID_NEWS_OFER_ENTP_CODE='', FID_COND_MRKT_CLS_CODE='', FID_INPUT_ISCD='010060',
             FID_TITL_CNTT='', FID_INPUT_DATE_1='20261218', FID_INPUT_HOUR_1='084000',
             FID_RANK_SORT_CLS_CODE='', FID_INPUT_SRNO='')


def fetch():
    from tools.pointb_local import minute_client
    from swing_insight.kis_minutes import BASE_URL
    client = minute_client()
    req = Request(BASE_URL+'/uapi/domestic-stock/v1/quotations/news-title?'+urlencode(QUERY),
                  headers={'authorization': 'Bearer '+client.ensure_token(), 'appkey': client.app_key,
                           'appsecret': client.app_secret, 'tr_id': PROVIDER, 'custtype': 'P'})
    return client._get_json(req)


def probe(db, transport=fetch):
    reserve(db, PROVIDER, DAY, QUERY)
    try:
        data = transport()
        if data.get('rt_cd') != '0' or not isinstance(data.get('output'), list):
            raise ValueError('NEWS_RESPONSE')
        rows = data['output']
        records = {}
        future = invalid = 0
        for r in rows:
            try:
                stamp = str(r['data_dt'])+str(r['data_tm'])
                if not stamp.isdigit() or len(stamp) != 14:
                    raise ValueError('TIME')
                published = datetime.strptime(stamp, '%Y%m%d%H%M%S').replace(tzinfo=KST)
                serial = r['cntt_usiq_srno'].strip()
                title = r['hts_pbnt_titl_cntt'].strip()
                tags = [r.get(f'iscd{i}', '').strip() for i in range(1, 11)]
                if not serial or not title or '010060' not in tags:
                    raise ValueError('MISMATCH')
            except (AttributeError, KeyError, TypeError, ValueError):
                invalid += 1
                continue
            if published >= before_open(DAY):
                future += 1
                continue
            records.setdefault(serial, (serial, published, title, r))
        times = sorted(r[1].isoformat() for r in records.values())
        result = dict(status='OK' if times and not future else 'CHECK', count=len(rows),
                      accepted=len(records), future=future, invalid=invalid,
                      duplicate=len(rows)-len(records)-invalid-future, first=times[0] if times else None,
                      last=times[-1] if times else None, decisionEligible=False)
    except Exception as exc:
        result = dict(status='FAILED', error=type(exc).__name__, decisionEligible=False)
        finish(db, PROVIDER, DAY, result, None, [])
        return result
    finish(db, PROVIDER, DAY, result, rows, records.values())
    return result


if __name__ == '__main__':
    os.umask(0o077)
    with closing(store()) as db:
        print(canonical(probe(db)))
