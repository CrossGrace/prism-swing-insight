"""Build synthetic KIS frames by official column name, so a wrong field position fails the tests."""
import json
from pathlib import Path

COLUMNS = json.loads(Path(__file__).with_name('columns.json').read_text())
DEFAULTS = dict(
    H0STCNT0=dict(MKSC_SHRN_ISCD='010060', STCK_CNTG_HOUR='100000', STCK_PRPR='164300', PRDY_VRSS_SIGN='5',
                  PRDY_CTRT='-10.02', ASKP1='164400', BIDP1='164300', ACML_VOL='1000', BSOP_DATE='20261223',
                  TRHT_YN='N', ASKP_RSQN1='11', BIDP_RSQN1='22', HOUR_CLS_CODE='0'),
    H0STASP0=dict(MKSC_SHRN_ISCD='010060', BSOP_HOUR='100001', HOUR_CLS_CODE='0', ASKP1='164500',
                  BIDP1='164200', ASKP_RSQN1='33', BIDP_RSQN1='44'),
    H0STPGM0=dict(MKSC_SHRN_ISCD='010060', STCK_CNTG_HOUR='100002', SELN_CNQN='300', SELN_TR_PBMN='49290000',
                  SHNU_CNQN='100', SHNU_TR_PBMN='16430000', NTBY_CNQN='-200', NTBY_TR_PBMN='-32860000'),
    H0STMKO0=dict(MKSC_SHRN_ISCD='010060', TRHT_YN='N', MKOP_CLS_CODE='', VI_CLS_CODE='N'),
    H0UPCNT0=dict(BSTP_CLS_CODE='0001', BSOP_HOUR='100003', PRPR_NMIX='4012.34', PRDY_VRSS_SIGN='2',
                  PRDY_CTRT='0.51', ACML_VOL='5000'),
    H0STCNI0=dict(CUST_ID='FAKEUSER', ACNT_NO='9999999901', ODER_NO='8888888888', OODER_NO='7777777777',
                  STCK_SHRN_ISCD='010060', CNTG_QTY='1', CNTG_UNPR='164300', STCK_CNTG_HOUR='100004',
                  CNTG_YN='2', ACNT_NAME='FAKENAME'),
)


def text(tr, extra=0, **values):
    """One record. `extra` adds fields KIS may append later."""
    row = {**DEFAULTS[tr], **values}
    assert set(row) <= set(COLUMNS[tr])
    return '^'.join([str(row.get(name, '')) for name in COLUMNS[tr]] + ['9']*extra)


def frame(tr, *rows, extra=0):
    rows = [text(tr, extra, **row) for row in rows or [{}]]
    return f'0|{tr}|{len(rows):03d}|' + '^'.join(rows)


def encrypted(tr, key, iv, **values):
    from base64 import b64encode
    from Crypto.Cipher import AES
    from Crypto.Util.Padding import pad
    data = AES.new(key.encode(), AES.MODE_CBC, iv.encode()).encrypt(pad(text(tr, **values).encode(), 16))
    return f'1|{tr}|001|' + b64encode(data).decode()
