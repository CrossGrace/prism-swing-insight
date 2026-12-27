"""WSL reference and decision input tests. No network, model or broker access."""
from datetime import datetime
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

from mi_service.store import KST, connect, decode, encode
from tools import local_luna, oci_r4, pointb_hourly, pointb_local as pb, selected_paper
from tools import refresh_agent_references as refs


DAY = '2026-12-22'
US = '2026-12-21'
RECEIVED = US+'T22:00:00Z'
CUTOFF = US+'T23:40:00Z'


def snapshot(root, checked=RECEIVED):
    def series(source, value):
        return dict(rows=[dict(date=US, value=value, source=source, received=RECEIVED)], error=None)
    pb.save(root/'index-closes.json', dict(version=1, checkedAt=checked, series=dict(
        SP500=series('KIS', 6001), NASDAQCOM=series('KIS', 20102), VIXCLS=series('CBOE', 17.25))))


@pytest.mark.parametrize('reference', [True, False])
def test_final_decision_and_saved_inputs_with_or_without_reference(tmp_path, monkeypatch, reference):
    snapshot(tmp_path)
    monkeypatch.setenv('PRISM_DISPLAY_FRED_ROOT', str(tmp_path))
    monkeypatch.setattr(pb, 'STATE', tmp_path)
    monkeypatch.setattr(pb, 'WATCH_ROOT', tmp_path)
    monkeypatch.setattr(pb, 'calendar', lambda: SimpleNamespace(session=lambda day: day==DAY))
    monkeypatch.setattr(selected_paper, 'STATE', tmp_path)
    at = datetime(2026,12,22,8,40,tzinfo=KST)
    class Morning(datetime):
        @classmethod
        def now(cls,zone):
            return at
    monkeypatch.setattr(pb, 'datetime', Morning)
    monkeypatch.setattr(pb, 'now', lambda: CUTOFF)
    monkeypatch.setattr(local_luna, 'stamp', lambda: CUTOFF)
    monkeypatch.setitem(sys.modules, 'tools.market_intelligence_calendar',
                        SimpleNamespace(sessions=lambda *_: [dict(date=DAY,usSession=US)]))
    monkeypatch.setattr(pb,'prices',lambda _:dict(sessions=[[US,[['151900',1,2,1,2,11]]]]))
    monkeypatch.setattr(pb,'preview',lambda *_:dict(mode='PAPER_ONLY', decisionEligible=False, priorClose=2))
    def evidence(*args):
        inputs = dict(REFERENCE='report', FRED=[
            dict(id='SP500',value=4321,observationDate=US,changePercent=20),
            dict(id='NASDAQCOM',value=18333,observationDate='2026-12-18'),
            dict(id='DGS10',value=4.18,observationDate=US)]) if reference else {}
        return inputs, {}, dict(today=1 if reference else 0,prior=0,mode='REFERENCE' if reference else 'PRICE_ONLY')
    monkeypatch.setattr(pb, 'evidence', evidence)
    expected = ['PRICE','FRED','INDEX_CLOSE'] if reference else ['PRICE','INDEX_CLOSE']
    thread = 'dcb32f25-f7fe-48a8-8032-f6c5074d2a6e'
    def execute(cmd,**kw):
        assert 'PRISM_DISPLAY_FRED_ROOT' not in kw['env']
        schema = decode(Path(cmd[cmd.index('--output-schema')+1]).read_bytes())
        assert schema['properties']['evidence_ids']['items']['enum'] == expected
        prompt = kw['input'].decode()
        packet = decode(prompt.splitlines()[-1])
        assert [r['value'] for r in packet['INDEX_CLOSE']] == [6001,20102,17.25]
        assert [r['source'] for r in packet['INDEX_CLOSE']] == ['KIS','KIS','CBOE']
        assert all(r['received']==RECEIVED and r['observationDate']==US for r in packet['INDEX_CLOSE'])
        assert '4321' not in prompt and '18333' not in prompt and prompt.count('20102') == 1
        assert ('4.18' in prompt) is reference
        assert ('web_search="live"' in cmd) is reference
        answer=dict(action='WAIT',risk='LOW',links=[],evidence_ids=['INDEX_CLOSE'],warning='risk',rationale='ok')
        events = [dict(type='thread.started',thread_id=thread),
                  dict(type='item.completed',item=dict(type='agent_message',text=encode(answer))),
                  dict(type='turn.completed')]
        return SimpleNamespace(returncode=0,stdout=chr(10).join(map(encode,events)).encode())
    monkeypatch.setattr(local_luna.subprocess, 'run', execute)
    result = dict(date=DAY)
    result['status'] = pb.perform('decision',DAY,result)
    assert result['status'] == 'PAPER_READY'
    pb.save(tmp_path/'status'/DAY/'decision.json', result)
    plan = selected_paper.opinion(tmp_path,'010060',DAY,at)
    assert plan['ids'] == expected
    assert plan['inputs']['mode'] == ('REFERENCE' if reference else 'PRICE_INDEX')
    assert plan['inputs']['indexCloses']['asOf'] == CUTOFF
    assert pointb_hourly.session(tmp_path,DAY,plan)[0] == thread
    assert oci_r4.collect(tmp_path, [(DAY,'090000','153000')], at)[0]['ids'] == expected
    assert pb.history_row(tmp_path,tmp_path/'status'/DAY,at)['inputs']['indexClose'] is True


def test_timestamp_and_fallback(tmp_path,monkeypatch):
    monkeypatch.setenv('PRISM_DISPLAY_FRED_ROOT',str(tmp_path))
    snapshot(tmp_path, US+'T23:40:01Z')
    inputs = dict(FRED=[dict(id='VIXCLS',value=15,observationDate=US)])
    info = {}
    pb.add_index_closes(inputs,info,CUTOFF,US)
    assert list(inputs) == ['FRED']
    assert info['indexCloses']['fallback'] == dict(SP500='MISSING',NASDAQCOM='MISSING',VIXCLS='FRED')
    snapshot(tmp_path)
    pb.add_index_closes(inputs,info,CUTOFF,'2026-12-18')
    assert list(inputs) == ['FRED']
    monkeypatch.delenv('PRISM_DISPLAY_FRED_ROOT')
    pb.add_index_closes(inputs,info,CUTOFF,US)
    assert info['indexCloses']['checkedAt'] is None


def test_reference_job_only_passes_display_directory_to_macro(tmp_path,monkeypatch):
    monkeypatch.setenv('PRISM_DISPLAY_FRED_ROOT',str(tmp_path))
    monkeypatch.setenv('FRED_API_KEY','fixture')
    monkeypatch.setenv('PERPLEXITY_API_KEY','fixture')
    for module in ('mi_service.store','tools.refresh_agent_references'):
        monkeypatch.setattr(module+'.now',lambda:pb.instant(CUTOFF))
    with connect(tmp_path/'reference',write=True,init='archive'):
        pass
    index = dict(asOf=CUTOFF,checkedAt=RECEIVED,rows=[dict(id='SP500',source='KIS',value=6001,
                 received=RECEIVED,observationDate=US)])
    macro = dict(report_date=DAY,phase='preopen',captured_at=CUTOFF, indicators=[],
                 executive_summary=dict(indexCloses=index,items=[dict(id='overnight',text='market',
                                        sources=[],indicatorIds=[],indexIds=['SP500'])]))
    def run(cmd,**opts):
        if cmd[-2] == 'macro':
            assert opts['env']['PRISM_DISPLAY_FRED_ROOT'] == str(tmp_path)
            return SimpleNamespace(stdout=encode(macro).encode())
        assert 'PRISM_DISPLAY_FRED_ROOT' not in opts['env']
        row = dict(report_date=DAY,phase='preopen',collected_at=CUTOFF,ticker='010060',
                   sections=[dict(id='company',summary='report',sources=[dict(title='news',url='https://example.com')])])
        return SimpleNamespace(stdout=encode(row).encode())
    monkeypatch.setattr(refs.subprocess,'run',run)
    refs.collect(tmp_path,dict(date=DAY),'node')
    with connect(tmp_path/'reference') as db:
        assert db.execute('SELECT COUNT(*) FROM summary').fetchone()[0] == 2
    index['rows'][0]['received'] = US+'T23:41:00Z'
    with pytest.raises(ValueError):
        refs.publish(tmp_path/'reference','macro',DAY,macro)
