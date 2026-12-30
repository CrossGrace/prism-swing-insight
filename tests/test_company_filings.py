"""tools.company_filings with a fake DART. No network."""
from datetime import date
import io
import json
import sqlite3
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
import zipfile

import pytest

from tools import company_filings as c, swing_alert

KEY = 'a'*40
TODAY = date(2026, 12, 24)
NAMES = {'010060': 'OCI홀딩스'}


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    """The stored times belong to TODAY too. The next run asks from ten days before the last one."""
    monkeypatch.setattr(c, 'now', lambda: f'{TODAY}T10:30:00.000000+00:00')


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


@pytest.fixture(autouse=True)
def told(monkeypatch):
    """Every message, instead of the real Telegram channel of this PC."""
    texts = []
    monkeypatch.setattr(swing_alert, 'announce', lambda text, at: texts.append(text) or True)
    return texts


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


@pytest.mark.parametrize('title,kind', [
    ('주요사항보고서(유상증자결정)', 'shares'),
    ('[기재정정]주요사항보고서(유상증자결정)', 'shares'),
    ('주요사항보고서(전환사채권발행결정)', 'shares'),
    ('주요사항보고서(유무상증자결정)', 'scale'),
    ('주요사항보고서(무상증자결정)', 'scale'),
    ('주요사항보고서(감자결정)', 'scale'),
    ('주식배당결정', 'scale'),
    ('주요사항보고서(회사분할결정)', 'scale'),
    ('주요사항보고서(회사분할합병결정)', 'scale'),
    ('[첨부정정]주요사항보고서(회사분할결정)', None),
    ('[첨부추가]주요사항보고서(회사합병결정)', None),
    ('주요사항보고서(감자결정)(자회사의 주요경영사항)', None),
    ('유상증자결정(종속회사의주요경영사항)', None),
    ('주요사항보고서(영업정지)(자회사의 주요경영사항)', 'danger'),
    ('해산사유발생(자회사의 주요경영사항)', None),
    ('해산사유발생', 'danger'),
    ('주권매매거래정지', 'danger'),
    ('주권매매거래정지해제', None),
    ('주권매매거래정지및정지해제(중요내용공시)', None),
    ('관리종목지정', 'danger'),
    ('관리종목지정해제', None),
    ('주요사항보고서(해외증권시장주권등상장폐지결정)', None),
    ('상장폐지결정', 'danger'),
    ('횡령ㆍ배임사실확인', 'danger'),
    ('주요사항보고서(회사합병결정)', 'merger'),
    ('주요사항보고서(주식교환ㆍ이전결정)', 'merger'),
    ('주요사항보고서(주식교환·이전결정)', 'merger'),
    ('합병등종료보고서(주식의포괄적교환ㆍ이전)', None),
    ('[기재정정]합병등종료보고서(회사합병결정)', None),
    ('현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정', 'record'),
    ('현금·현물배당을위한주주명부폐쇄(기준일)결정', 'record'),
    ('현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정(자회사의 주요경영사항)', None),
    ('주주명부폐쇄기간또는기준일설정', None),
    ('현금ㆍ현물배당결정', None),
    ('주요사항보고서(자기주식취득결정)', None),
    ('조회공시요구(풍문또는보도)', None),
])
def test_only_titles_that_matter_have_a_kind(title, kind):
    assert (c.matter(title) or (None,))[0] == kind


def test_a_new_filing_is_told_once_and_old_ones_never(tmp_path, site, told):
    site.filings = [filing('20260301000001', '주요사항보고서(유상증자결정)')]
    run(tmp_path, site)
    assert told == []
    site.filings += [filing('20261224000001', '주요사항보고서(감자결정)'), filing('20261224000002', '금전대여결정')]
    run(tmp_path, site)
    assert len(told) == 1 and '감자결정 (12/24)' in told[0] and '유상증자' not in told[0] and '금전' not in told[0]
    run(tmp_path, site)
    assert len(told) == 1


def test_a_filing_that_arrives_after_more_than_three_days_is_not_told(tmp_path, site, told):
    site.filings = [filing('20261220000001', '주요사항보고서(유상증자결정)')]
    _, db = run(tmp_path, site)
    assert told == [] and db.execute('SELECT count(*) FROM filings').fetchone() == (1,)
    site.filings.append(filing('20261221000001', '주요사항보고서(감자결정)'))
    run(tmp_path, site)
    assert len(told) == 1 and '유상증자' not in told[0]


def test_a_filing_of_a_failed_company_is_not_told(tmp_path, site, told):
    with c.store(tmp_path/c.FILE) as db:
        db.execute("INSERT INTO companies VALUES('005930','00126380','삼성전자','x')")
    site.filings = [filing('20261224000001', '주요사항보고서(감자결정)')]

    def send(url):
        if 'corp_code=00126380' not in url:
            return site(url)
        # The first row is good. The second one stops the company after it.
        return json.dumps(dict(status='000', total_page=1, list=[
            filing('20261224000003', '주요사항보고서(유상증자결정)', '00126380', '005930'),
            filing('20261224000004', '주요사항보고서(유상증자결정)')])).encode()
    code, db = run(tmp_path, send, names={**NAMES, '005930': '삼성전자'})
    assert code == 1 and db.execute('SELECT symbol FROM filings').fetchall() == [('010060',)]
    assert len(told) == 1 and 'OCI홀딩스 · 감자결정' in told[0] and '삼성전자' not in told[0]


@pytest.mark.parametrize('broken,printed', [(False, '중요 공시 알림을 보내지 못했습니다.'), (True, 'RuntimeError')])
def test_a_failed_message_changes_neither_the_store_nor_the_exit_code(tmp_path, site, monkeypatch, capsys, broken, printed):
    def announce(text, at):
        if broken:
            raise RuntimeError(KEY)
        return False
    monkeypatch.setattr(swing_alert, 'announce', announce)
    site.filings = [filing('20261224000001', '주요사항보고서(유상증자결정)')]
    code, db = run(tmp_path, site)
    assert code == 0 and db.execute('SELECT count(*) FROM filings').fetchone() == (1,)
    output = capsys.readouterr()
    assert output.out.splitlines()[-1] == printed and KEY not in output.out+output.err


def test_the_fourth_filing_is_only_counted():
    text = c.note([('005930', '삼성전자', '주요사항보고서(감자결정)', '2026-12-24')]*4, TODAY)
    assert text.count('삼성전자 · 감자결정 (12/24)') == 3
    assert text.splitlines()[-1] == '외 1건은 대시보드에서 확인해 주십시오.'


def test_the_exact_message_survives_the_guard_before_sending():
    text = c.note([('010060', 'OCI홀딩스', '주요사항보고서(유상증자결정)', '2026-12-28')], date(2026, 12, 28))
    assert swing_alert.clean(text) == """중요 공시가 나왔습니다.
OCI홀딩스 · 유상증자결정 (12/28)
과거 자료에서는 이런 공시 뒤 60거래일 동안 비슷한 종목보다 평균 6.2%p 더 내렸습니다.
자동 매매는 공시를 판단에 쓰지 않습니다. OCI홀딩스를 새로 사는 것을 멈추시려면 클로드에게 “새 매수 멈춰”라고 말씀하시거나 PC에서 prism-swing live revoke 를 실행해 주십시오. \
보유한 주식의 매도는 계속합니다."""


def test_a_correction_is_marked_and_a_subsidiary_stays_visible():
    text = c.note([('005930', '삼성전자', '[기재정정]주요사항보고서(영업정지)(자회사의 주요경영사항)', '2026-12-24')], TODAY)
    assert text.splitlines()[1] == '정정: 삼성전자 · 영업정지(자회사의 주요경영사항) (12/24)'


@pytest.mark.parametrize('symbol,title,shown', [
    ('010060', '주요사항보고서(감자결정)', True),
    ('010060', '현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정', False),
    ('005930', '주요사항보고서(감자결정)', False),
])
def test_only_the_stock_with_real_money_gets_the_command(symbol, title, shown):
    assert ('prism-swing live revoke' in c.note([(symbol, 'x', title, '2026-12-24')], TODAY)) is shown
