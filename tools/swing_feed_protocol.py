"""KIS realtime frames as typed values. No I/O, no credentials and no logging here.

Field positions follow the column lists of the official sample repository
(koreainvestment/open-trading-api, examples_user/domestic_stock/domestic_stock_functions_ws.py,
read 2026-12-22) and are checked against a copy of them in tests/fixtures/swing_feed/columns.json.

The sample names the fields but not the values they take. UNCONFIRMED until seen on a live session:
- H0STMKO0 VI_CLS_CODE and TRHT_YN are read as Y/N, any other value means "unknown";
- H0STMKO0 has 11 fields in the present sample and 10 in the older one of the same repository
  (legacy/websocket/python/ws_domestic_overseas_all.py), which lacks only the last, EXCH_CLS_CODE. Both are accepted.
  The first live frame (2026-12-29) was refused by the bound of 11, and its text was not kept;
- H0STASP0 HOUR_CLS_CODE 0 = continuous trading, C = VI auction (public client libraries). Seen live in 2026-12:
  B before the open, A in the closing auction, C and B in turn during a VI, each with an expected price;
- H0STMKO0 MKOP_CLS_CODE 164 = market suspension, 174 = circuit breaker (public code table only);
- H0STPGM0 figures are taken as day totals, and the unit of its amounts is not documented.
"""
from base64 import b64decode
from datetime import datetime
import json
import re

from mi_service.store import KST

PRICE, BOOK, PROGRAM = 'H0STCNT0', 'H0STASP0', 'H0STPGM0'
NOTICE, STATUS, INDEX = 'H0STCNI0', 'H0STMKO0', 'H0UPCNT0'

# TR: (least fields in one record, {name: position}). KIS appends new fields at the end (H0STCNT0 grew
# from 46 to 47 in 2026-09), so the real width comes from the frame and these are only lower bounds.
LAYOUT = {
    PRICE: (46, dict(key=0, time=1, price=2, sign=3, rate=5, ask=10, bid=11, volume=13, date=33,
                     halted=35, askQty=36, bidQty=37)),
    BOOK: (59, dict(key=0, time=1, phase=2, ask=3, bid=13, askQty=23, bidQty=33, expected=47, expectedQty=48)),
    PROGRAM: (11, dict(key=0, time=1, sellQty=2, sellAmount=3, buyQty=4, buyAmount=5, netQty=6, netAmount=7)),
    STATUS: (10, dict(key=0, halted=1, operation=3, vi=8)),
    INDEX: (30, dict(key=0, time=1, value=2, sign=3, volume=5, rate=9)),
    # Customer, account, order numbers and the account name (0-3, 17) are never read out of the record.
    NOTICE: (26, dict(key=8, filled=13)),
}
OVERTIME_VI = 9     # The last field of a short H0STMKO0 record, also Y/N.
IN_USE = 'OPSP8996'


class Malformed(ValueError):
    """A frame that cannot be trusted. Carries the TR only, never the payload."""
    def __init__(self, tr):
        super().__init__('malformed frame')
        self.tr = tr if tr in LAYOUT else None


def subscription(approval, tr, key):
    return json.dumps(dict(
        header={'approval_key': approval, 'custtype': 'P', 'tr_type': '1', 'content-type': 'utf-8'},
        body=dict(input=dict(tr_id=tr, tr_key=key))))


def control(raw, expected=None):
    """A JSON system message. The tr_key is dropped because it is the HTS ID for fill notices."""
    try:
        message = json.loads(raw)
        body = message.get('body') or {}
        output = body.get('output') or {}
        text = str(body.get('msg1') or '').upper()
        code = str(body.get('msg_cd') or '')
        header = message['header']
        matches = expected is not None and (header.get('tr_id'), header.get('tr_key')) == expected
        return dict(tr=header.get('tr_id'), matches=matches,
                    code=code if re.fullmatch('[A-Z]{4}[0-9]{4}', code) else 'UNKNOWN',
                    ok=body.get('rt_cd') == '0' or code == 'OPSP0002',
                    inUse=code == IN_USE or 'ALREADY IN USE' in text,
                    badKey='INVALID APPROVAL' in text,
                    secret=(output.get('key'), output.get('iv')))
    except (AttributeError, KeyError, TypeError, ValueError):
        raise Malformed(None) from None


def decrypt(text, secret):
    """AES-256-CBC as in trading/kis_auth.py, which cannot be imported without its account file."""
    from Crypto.Cipher import AES
    from Crypto.Util.Padding import unpad
    key, iv = (part.encode() for part in secret)
    return unpad(AES.new(key, AES.MODE_CBC, iv).decrypt(b64decode(text)), AES.block_size).decode()


def records(raw, secret=None):
    """Split one data frame into (tr, [record]). A frame that does not divide evenly is refused whole."""
    parts = raw.split('|', 3)
    tr = parts[1] if len(parts) == 4 else None
    if tr not in LAYOUT or not re.fullmatch('[0-9]{1,4}', parts[2]) or int(parts[2]) == 0:
        raise Malformed(tr)
    text = parts[3]
    if parts[0] == '1':
        try:
            text = decrypt(text, secret)
        except (AttributeError, TypeError, ValueError):
            raise Malformed(tr) from None
    fields = text.split('^')
    least, places = LAYOUT[tr]
    width, rest = divmod(len(fields), int(parts[2]))
    if rest or width < least:
        raise Malformed(tr)
    # Without one of its middle columns a long record is as wide as a short one, and the overtime flag would be read as
    # the VI flag. Then the exchange code stands in the last place.
    if tr == STATUS and width == least and any(
            fields[start+OVERTIME_VI].strip() not in ('Y', 'N') for start in range(0, len(fields), width)):
        raise Malformed(tr)
    return tr, [{name: fields[start+place].strip() for name, place in places.items()}
                for start in range(0, len(fields), width)]


def number(text, pattern='[+-]?[0-9]{1,18}', cast=int):
    """A blank or odd field is unknown, not zero."""
    return cast(text) if re.fullmatch(pattern, text or '') else None


def decimal(text):
    return number(text, r'[+-]?[0-9]{1,12}(\.[0-9]{1,6})?', float)


def rate(sign, text):
    """Percent change with its direction: 1-2 up, 3 flat, 4-5 down. A contradiction is unknown."""
    size, way = decimal(text), {'1': 1, '2': 1, '3': 0, '4': -1, '5': -1}.get(sign)
    if size is None or way is None or (way == 0 and size) or (way == 1 and size < 0):
        return None
    return way*abs(size)


def moment(day, clock):
    """Exchange time in KST. `day` is YYYYMMDD."""
    if not re.fullmatch('[0-9]{8}', day or '') or not re.fullmatch('[0-9]{6}', clock or ''):
        return None
    try:
        return datetime.strptime(day+clock, '%Y%m%d%H%M%S').replace(tzinfo=KST)
    except ValueError:
        return None


def won(amount, quantity, price):
    """Won per unit of an undocumented amount field, read off its own average price. None if unclear."""
    if not amount or not quantity or not price or amount < 0 or quantity < 0:
        return None
    return next((unit for unit in (1, 1000, 1_000_000) if price/2 < amount*unit/quantity < price*2), None)
