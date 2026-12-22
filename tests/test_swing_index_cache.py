import json
from pathlib import Path
import shutil
import subprocess

import pytest

from tools import swing_index_cache as c

TIME = '2026-12-22T00:00:00Z'
CUTOFF = '2026-12-22T09:00:00+09:00'


def prices(source='CBOE'):
    return {code: [dict(source=source if code=='VIXCLS' else 'KIS', received=TIME,
                        value=17 if code=='VIXCLS' else 7300.01, date='2026-12-21')] for code in c.CODES}


def test_preference_revisions_and_failures(tmp_path):
    root = tmp_path/'indexes'
    first = c.update(root, prices, lambda: TIME)
    assert c.read_closes(root, CUTOFF)==first
    assert c.read_closes(root, '2026-12-22T08:59:59+09:00') is None
    second = prices('KIS')
    second['VIXCLS'][0]['value']=16.6
    second['NASDAQCOM']=[]
    second['SP500'][0].update(date='2026-12-18', value=7301.33)
    stamp='2026-12-22T00:00:01Z'
    data=c.update(root, lambda:second, lambda:stamp)
    assert data['series']['VIXCLS']['rows']==first['series']['VIXCLS']['rows']
    assert data['series']['NASDAQCOM']['error']=='unavailable'
    assert data['series']['NASDAQCOM']['rows']==first['series']['NASDAQCOM']['rows']
    assert data['series']['SP500']['error']=='unavailable'
    assert len(data['series']['SP500']['rows'])==2
    assert len(list((root/'index-receipts').glob('*.json')))==2
    assert c.read_closes(root, stamp)==data
    bad=prices()
    bad['SP500'][0]['received']='2026-12-23T00:00:00Z'
    with pytest.raises(ValueError):
        c.update(root, lambda:bad, lambda:'2026-12-22T00:00:02Z')
    assert c.read_closes(root, stamp)==data


def test_safety_and_empty_sources(tmp_path):
    for p in [tmp_path, tmp_path/'wrong']:
        assert c.read_closes(p,TIME) is None
    root=tmp_path/'real'
    empty=c.update(root, lambda:{}, lambda:TIME)
    assert all(s==dict(rows=[],error='unavailable') for s in empty['series'].values())
    link=tmp_path/'link'
    link.symlink_to(root)
    assert c.read_closes(link,TIME) is None
    with pytest.raises(ValueError):
        c.update(link,prices,lambda:TIME)
    (root/c.FILE).write_text('wrong')
    with pytest.raises(ValueError):
        c.update(root,prices,lambda:TIME)
    assert (root/c.FILE).read_text()=='wrong'


def test_both_readers_enforce_same_asof_contract(tmp_path):
    paths=[]
    changes=[{},dict(value=0),dict(value=True),dict(source='CBOE'),dict(source='unexpected'),
             dict(received='2026-12-21T21:14:59Z'),dict(date='2026-12-22'),dict(synthetic=True),
             dict(date='2026-12-20'),dict(received='2026-12-22T00:00:01Z')]
    for i,change in enumerate(changes):
        data=c.merge(None,prices(),TIME)
        data['series']['NASDAQCOM']['rows'][0].update(change)
        dest=tmp_path/str(i)
        dest.mkdir()
        paths.append(str(dest))
        (dest/c.FILE).write_text(json.dumps(data))
        assert (c.read_closes(dest,CUTOFF) is not None)==(i==0)
    if not shutil.which('node'):
        pytest.skip('Node not installed')
    result=subprocess.check_output(['node','--input-type=module','-e',"""
        import {readIndexCloses} from './tools/swing_index_cache.mjs';
        const [cutoff,...paths]=process.argv.slice(1);
        const checks=await Promise.all(paths.map(path=>readIndexCloses(path,cutoff)));
        console.log(JSON.stringify(checks.map(Boolean)));
    """,CUTOFF,*paths],cwd=Path(__file__).resolve().parents[1],text=True)
    assert json.loads(result)==[True]+[False]*(len(paths)-1)
