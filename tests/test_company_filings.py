"""tools.company_filings with a fake DART. No network."""
from datetime import date
import io
import json
import sqlite3
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
import zipfile

import pytest

from tools import company_filings as c

KEY = 'a'*40
TODAY = date(2026, 12, 24)
NAMES = {'010060': 'OCI홀딩스'}


def filing(receipt, title, corp='00117212', symbol='010060'):
    return dict(corp_code=corp, stock_code=symbol, report_nm=title, rcept_no=receipt, flr_nm='OCI홀딩스',
                rcept_dt=receipt[:8], rm='')


def account(receipt, year, report, name='매출액', place='23', amount='1,000', **changes):
    return dict(dict(rcept_no=receipt, reprt_code=report, bsns_year=str(year), corp_code='00117212', stock_code='010060',
                     fs_div='CFS', sj_div='IS', account_nm=name, ord=place, currency='KRW', thstrm_amount=amount,
                     thstrm_add_amount='3,000', frmtrm_amount='-', frmtrm_add_amount=''), **changes)


class Site:
    def __init__(self):
        self.filings, self.accounts, self.asked, self.fail = [], {}, [], []

    def __call__(self, url):
        name, query = urlsplit(url).path.split('/')[-1], {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}
        assert query.pop('crtfc_key') == KEY
        self.asked.append((name, query))
        if self.fail:
            raise self.fail.pop(0)
        if name == 'corpCode.xml':
            body = io.BytesIO()
            with zipfile.ZipFile(body, 'w') as archive:
                archive.writestr('CORPCODE.xml', '<result><list><corp_code>00117212</corp_code><corp_name>OCI홀딩스</corp_name>'
                                 '<stock_code>010060</stock_code></list><list><corp_code>1</corp_code><corp_name>x</corp_name>'
                                 '<stock_code> </stock_code></list></result>')
            return body.getvalue()
        if name == 'list.json':
            rows = [r for r in self.filings if query['bgn_de'] <= r['rcept_dt'] <= query['end_de']]
            page = int(query['page_no'])
            rows, pages = rows[(page-1)*2:page*2], (len(rows)+1)//2     # Two rows a page.
        else:
            rows, pages = self.accounts.get((query['bsns_year'], query['reprt_code']), []), None
        return json.dumps(dict(status='000', list=rows, total_page=pages) if rows else dict(status='013')).encode()


@pytest.fixture
def site():
    return Site()


def run(tmp_path, site, today=TODAY, names=NAMES):
    code = c.sync(tmp_path, c.Dart(KEY, site, lambda _: None), names, today)
    return code, sqlite3.connect(tmp_path/c.FILE)


def test_first_run_stores_everything_and_the_second_only_what_is_new(tmp_path, site):
    site.filings = [filing('20261113000001', '분기보고서 (2026.09)'), filing('20260813000001', '반기보고서  (2026.06)'),
                    filing('20261223000001', '금전대여결정')]
    site.accounts = {('2026', '11014'): [account('20261113000001', 2026, '11014')],
                     ('2026', '11012'): [account('20260813000001', 2026, '11012')]}
    code, db = run(tmp_path, site)
    assert code == 0
    assert db.execute('SELECT count(*) FROM filings').fetchone() == (3,)
    assert db.execute('SELECT filed,title FROM filings ORDER BY filed').fetchall()[0] == ('2026-08-13', '반기보고서 (2026.06)')
    assert db.execute('SELECT amount,total,before,before_total FROM accounts').fetchall() == [(1000, 3000, None, None)]*2
    before = len(site.asked)
    code, db = run(tmp_path, site)
    assert code == 0 and [name for name, _ in site.asked[before:]] == ['list.json']
    assert site.asked[-1][1]['bgn_de'] > c.FIRST
    assert db.execute('SELECT result,filings,accounts FROM runs').fetchall() == [('OK', 3, 2), ('OK', 0, 0)]
    assert (tmp_path/c.FILE).stat().st_mode & 0o077 == 0


def test_a_corrected_report_adds_a_version_and_keeps_the_old_one(tmp_path, site):
    site.filings = [filing('20261113000001', '분기보고서 (2026.09)')]
    site.accounts = {('2026', '11014'): [account('20261113000001', 2026, '11014')]}
    run(tmp_path, site)
    site.filings.append(filing('20261220000001', '[기재정정]분기보고서 (2026.09)'))
    _, db = run(tmp_path, site)                    # DART still gives the old figures.
    assert db.execute('SELECT count(*) FROM asked').fetchone() == (1,)
    site.accounts = {('2026', '11014'): [account('20261220000001', 2026, '11014', amount='900')]}
    _, db = run(tmp_path, site)
    assert db.execute('SELECT receipt,amount FROM accounts ORDER BY receipt').fetchall() == [
        ('20261113000001', 1000), ('20261220000001', 900)]
    assert db.execute('SELECT count(*) FROM asked').fetchone() == (2,)


def test_a_failed_company_leaves_nothing_half_written_and_the_key_is_never_shown(tmp_path, site, capsys):
    site.filings = [filing('20261113000001', '분기보고서 (2026.09)')]
    site.accounts = {('2026', '11014'): [account('20261113000001', 2026, '11014', stock_code='005930')]}
    code, db = run(tmp_path, site)
    assert code == 1
    assert db.execute('SELECT count(*) FROM filings').fetchone() == (0,)
    assert db.execute('SELECT result FROM runs').fetchall() == [('WRONG_COMPANY',)]
    site.fail = [HTTPError('https://x/?crtfc_key='+KEY, 500, 'x', None, None)]*3
    code, db = run(tmp_path, site)
    assert code == 1 and db.execute('SELECT result FROM runs').fetchall()[-1] == ('HTTP_500',)
    output = capsys.readouterr()
    assert KEY not in output.out+output.err


def test_one_unknown_company_does_not_stop_the_others(tmp_path, site):
    site.filings = [filing('20261223000001', '금전대여결정')]
    code, db = run(tmp_path, site, names={**NAMES, '000001': 'x'})
    assert code == 1
    assert dict(db.execute('SELECT symbol,result FROM runs')) == {'000001': 'UNKNOWN_COMPANY', '010060': 'OK'}


def test_a_refused_key_or_an_odd_reply_is_reported(tmp_path, site):
    dart = c.Dart(KEY, lambda url: b'{"status":"020","message":"x"}', lambda _: None)
    with pytest.raises(c.Stopped, match='DART_020'):
        dart.rows('list.json')
    dart = c.Dart(KEY, lambda url: b'<html>', lambda _: None)
    with pytest.raises(c.Stopped, match='INVALID_REPLY'):
        dart.rows('list.json')


def test_the_key_file_must_be_private(tmp_path):
    file = tmp_path/'key'
    file.write_text(KEY+'\n')
    file.chmod(0o644)
    with pytest.raises(c.Stopped, match='PRIVATE_KEY_REQUIRED'):
        c.access_key(file)
    file.chmod(0o600)
    assert c.access_key(file) == KEY
