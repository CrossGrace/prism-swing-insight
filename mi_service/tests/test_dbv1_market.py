import struct
import zlib

import pytest

import test_dbv1
from png_check import decode_rgb
from test_dbv1 import D, MON, Lab, PRICES, clock
from test_dbv1_pattern import SHAPE, minutes, load, search


@pytest.mark.parametrize('gap',[False, True])
def test_two_buckets_and_exact_gap(tmp_path,gap):
    lab = Lab(tmp_path/'db')
    lab.t = clock(D,'09:10')
    rows = minutes(D,[10,20])
    if gap:
        rows.pop(2)
    load(lab,rows)
    data = lab.read(PRICES,interval='5m',bars=2)
    assert data['gaps']==([clock(D,'09:03')] if gap else [])
    assert data['count']==(1 if gap else 2)
    assert data['points'][-1]['volume']=='500' and data['points'][-1]['close']=='20'
    assert all(len(p['input_ids'])==5 for p in data['points'])


def test_short_session_with_phase(tmp_path,monkeypatch):
    cfg = test_dbv1.calendar()
    next(d for d in cfg['sessions'] if d['date']==MON)['close']='13:00'
    cfg['continuous'] = {MON:dict(start=clock(MON,'09:00'),end=clock(MON,'12:50'))}
    monkeypatch.setattr(test_dbv1,'calendar',lambda:cfg)
    lab = Lab(tmp_path/'db')
    lab.t = clock(D,'10:40')
    load(lab,minutes(MON,SHAPE+[101]*3)+minutes(D,SHAPE))
    data = search(lab)
    assert data['status']=='matched' and data['matches'][0]['start']==clock(MON,'09:00')
    assert not data['coverage']['unsupported_sessions']


def test_multiple_idat_and_corruption(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.t = clock(D,'09:05')
    load(lab,minutes(D,[100]))
    png = lab.get(PRICES,interval='5m',format='png')[2]
    blocks = bytearray(png[:8])
    pos = 8
    while pos<len(png):
        size,tag = struct.unpack_from('>I4s',png,pos)
        payload = png[pos+8:pos+8+size]
        parts = [payload[:size//2],payload[size//2:]] if tag==b'IDAT' else [payload]
        for part in parts:
            blocks.extend(struct.pack('>I',len(part))+tag+part+struct.pack('>I',zlib.crc32(tag+part)))
        pos += size+12
    assert blocks.count(b'IDAT')>=2 and decode_rgb(bytes(blocks))==decode_rgb(png)
    blocks[blocks.index(b'IDAT')+4] ^= 1
    with pytest.raises(ValueError):
        decode_rgb(bytes(blocks))


def test_raw_availability_cannot_be_bypassed(tmp_path):
    lab = Lab(tmp_path/'db')
    lab.t = clock(D,'09:10')
    load(lab,minutes(D,[10,20]))
    with lab.store.write() as db:
        db.execute('UPDATE db1_raw SET available=? WHERE id IN (SELECT id FROM db1_bars WHERE end=?)',
                   (clock(D,'09:11'),clock(D,'09:02')))
    data = lab.read(PRICES,interval='5m',bars=2)
    assert data['count']==1 and data['gaps']==[clock(D,'09:02')]
    assert search(lab)['coverage']['invalid']==1
